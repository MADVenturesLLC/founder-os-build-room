/**
 * T7: the Founder's act on a T6 request — Phase 5 build step 3
 * (FOUNDER-ACT-20261201-BR-PHASE5-STEP3, B3), as
 * FOUNDER-RULING-20261117-BR-JOURNAL-PHASE5 C5 to C7 and Part E set it, with
 * the stored `command_id` of FOUNDER-RULING-20261117-BR-T7-COMMAND-ID B1
 * (contract §2, §8.3).
 *
 * `POST /control-plane/rooms/:roomId/t7` records `decision.answered`,
 * `command.approved`, `command.denied` or `ceiling.raised`, moving the room
 * from BLOCKED_ON_FOUNDER to BUILDING under G7 (bound to request id). It is
 * the only way those events enter a ledger: the generic route refuses all
 * four (`governed-events.ts`, ruling F1).
 *
 * Authentication (C6, E1): the Founder-held `PHASE3_ADJUDICATION_TOKEN`, the
 * request id and the exact `subject_digest` being decided. With the token
 * unset the route answers 503 `t7_act_disabled` before it reads the body:
 * fail closed, no fallback to any other credential.
 *
 * Under the room lock, before the reducer sees anything, the act is refused
 * and writes nothing (C7) when the room is not BLOCKED_ON_FOUNDER; when the
 * request id is not the room's open request (one already answered, another
 * room's, or none); when the digest is not the one the request recorded; when
 * the act does not answer the request's event; or, for `ceiling.raised`, when
 * the new ceiling does not exceed the one the request recorded. The open
 * request is the room's latest T6 entry with no T7 entry after it.
 *
 * Nothing the caller sends becomes the act's binding. The Builder command
 * (the row's `command_id`, T7-COMMAND-ID B1), the subject digest written to
 * the row and the plan hash all come from the room's own record: the first
 * two from the T6 entry's stored payload, the plan hash from the room's T5.
 * The caller's digest is only compared. The answer to a `decision.requested`
 * is stored exactly as given and its digest formed from those bytes; an
 * answer `redactText` would change is refused whole, never altered (spec
 * (f)), before anything is read or written.
 *
 * The decision record (spec (d) v2) is journaled on the same client after the
 * transition, and if it cannot be written the transition rolls back with it:
 * the act has taken effect only when both commit (C6, contract §1.4).
 * Delivery of the committed act to the Gateway (C8) is the Gateway side of
 * this step.
 *
 * `GET /control-plane/rooms/:roomId/t6-request`, behind the API token, reads
 * the room's open request so the Founder can see what they decide: its id, its
 * event, the subject as carried (a field that may hold credential material
 * withheld whole) and its digest. It writes nothing.
 */

import { randomUUID } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { snapshot, type LedgerEntry, type LedgerState, type LifecycleEvent } from '../../ledger/src/index.js';
import {
  T7_DECISION_EVENTS,
  TOKEN_CEILING_PATTERN,
  answerDigest,
  containsCredentialMaterial,
  isHex64,
  isT7DecisionEvent,
  textNeedsWithholding,
  type T7DecisionEvent,
} from '../../journal/src/index.js';
import type { PostgresLedgerStore } from './store.js';
import {
  JournalCredentialMaterialError,
  JournalLifecycleReferenceError,
  JournalRuntimeNotAuthorizedError,
  JournalSequenceError,
  JournalStoreUnavailableError,
  type AppendedRecord,
  type JournalStore,
} from './journal-store.js';
import { PLAN_DECISION_AUTHORIZATION_REF } from './plan-decision.js';
import { approvedPlanHash } from './runtime-room-binding.js';
import {
  T6_PAYLOAD_MEMBER,
  T6_SUBJECT_EVIDENCE,
  T7_ANSWER_EVIDENCE,
  T7_PAYLOAD_MEMBER,
  answers,
  isT6Event,
  readT6Payload,
  type T6Event,
  type T6RequestPayload,
  type T7ActPayload,
} from './t6-t7-events.js';

export const T7_ACT_BODY_LIMIT = '64kb';
export const ANSWER_MAX_LENGTH = 20_000;

export interface T7ActRequest {
  readonly decision: T7DecisionEvent;
  readonly requestId: string;
  readonly subjectDigest: string;
  /** `decision.answered` only. */
  readonly answer?: string;
  /** `ceiling.raised` only: canonical ASCII decimal, at least 1. */
  readonly newTokenCeiling?: string;
  readonly eventId?: string;
  readonly actualModel: string;
  readonly executionSurface: string;
}

export type T7ActValidation =
  | { readonly ok: true; readonly value: T7ActRequest }
  | { readonly ok: false; readonly status: 400; readonly error: string; readonly message: string };

const KNOWN = new Set(['decision', 'requestId', 'subjectDigest', 'answer', 'newTokenCeiling', 'eventId', 'attribution']);
const ID_MAX_LENGTH = 200;

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= ID_MAX_LENGTH;
}

/** Validate the body. Reasons name fields and never echo a value. */
export function validateT7ActBody(body: unknown): T7ActValidation {
  const bad = (message: string): T7ActValidation => ({ ok: false, status: 400, error: 'invalid_request', message });
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return bad('body must be an object');
  const b = body as Record<string, unknown>;
  for (const key of Object.keys(b)) if (!KNOWN.has(key)) return bad('body carries a field outside the T7 act shape');
  const decision = b['decision'];
  if (typeof decision !== 'string' || !isT7DecisionEvent(decision)) {
    return bad(`decision must be one of ${T7_DECISION_EVENTS.join(', ')}`);
  }
  if (!isId(b['requestId'])) return bad(`requestId must be a non-empty string of at most ${ID_MAX_LENGTH} characters`);
  const digest = b['subjectDigest'];
  if (typeof digest !== 'string' || !isHex64(digest)) return bad('subjectDigest must be 64 lowercase hex characters');
  const answer = b['answer'];
  if (decision === 'decision.answered') {
    if (typeof answer !== 'string' || answer.trim() === '') return bad('answer is required for decision.answered');
    if (answer.length > ANSWER_MAX_LENGTH) return bad(`answer is longer than ${ANSWER_MAX_LENGTH}`);
  } else if (answer !== undefined) {
    return bad('answer is carried by decision.answered alone');
  }
  const ceiling = b['newTokenCeiling'];
  if (decision === 'ceiling.raised') {
    if (typeof ceiling !== 'string' || !TOKEN_CEILING_PATTERN.test(ceiling)) {
      return bad('newTokenCeiling is required for ceiling.raised: canonical ASCII decimal, at least 1');
    }
  } else if (ceiling !== undefined) {
    return bad('newTokenCeiling is carried by ceiling.raised alone');
  }
  const eventId = b['eventId'];
  if (eventId !== undefined && !isId(eventId)) {
    return bad(`eventId, when present, must be a non-empty string of at most ${ID_MAX_LENGTH} characters`);
  }
  const attribution = b['attribution'];
  if (typeof attribution !== 'object' || attribution === null || Array.isArray(attribution)) {
    return bad('attribution is required: { actualModel, executionSurface } of the relaying surface');
  }
  const a = attribution as Record<string, unknown>;
  for (const key of Object.keys(a)) {
    if (key !== 'actualModel' && key !== 'executionSurface') return bad('attribution carries a field outside { actualModel, executionSurface }');
  }
  if (typeof a['actualModel'] !== 'string' || a['actualModel'].trim() === '') return bad('attribution.actualModel is required');
  if (typeof a['executionSurface'] !== 'string' || a['executionSurface'].trim() === '') return bad('attribution.executionSurface is required');
  return {
    ok: true,
    value: {
      decision,
      requestId: b['requestId'] as string,
      subjectDigest: digest,
      ...(decision === 'decision.answered' ? { answer: answer as string } : {}),
      ...(decision === 'ceiling.raised' ? { newTokenCeiling: ceiling as string } : {}),
      ...(eventId === undefined ? {} : { eventId: eventId as string }),
      actualModel: a['actualModel'],
      executionSurface: a['executionSurface'],
    },
  };
}

// ---------------------------------------------------------------------------
// The open request

export type T7RefusalCode =
  | 'not_blocked'
  | 'no_open_request'
  | 'request_already_answered'
  | 'request_not_open'
  | 'request_unreadable'
  | 'subject_digest_mismatch'
  | 'decision_does_not_answer'
  | 'ceiling_not_raised'
  | 'no_approved_plan';

export class T7ActRefusedError extends Error {
  constructor(
    readonly code: T7RefusalCode,
    readonly reason: string,
  ) {
    super(`T7 act refused (${code}): ${reason}`);
    this.name = 'T7ActRefusedError';
  }
}

/** The room's open T6 request: its latest T6 entry with no T7 entry after it, or `null`. */
export function openRequestEntry(state: LedgerState): LedgerEntry | null {
  for (let i = state.entries.length - 1; i >= 0; i -= 1) {
    const entry = state.entries[i];
    if (entry === undefined) continue;
    if (entry.transition === 'T7') return null;
    if (entry.transition === 'T6') return entry;
  }
  return null;
}

const T6_PAYLOAD_SQL = `SELECT e.payload->'${T6_PAYLOAD_MEMBER}' AS t6
  FROM public.build_room_events AS e
 WHERE e.room_id = $1::uuid AND e.event_id = $2 AND e.outcome = 'transition'`;

/** The one read the open request needs: a pool or a client inside the room's transaction. */
export interface PayloadReader {
  query(sql: string, values: readonly unknown[]): Promise<{ readonly rows: readonly { readonly t6?: unknown }[] }>;
}

/** The open request's stored payload, read on the given client. */
async function readOpenPayload(client: PayloadReader, roomId: string, entry: LedgerEntry): Promise<T6RequestPayload> {
  const { rows } = await client.query(T6_PAYLOAD_SQL, [roomId, entry.eventId]);
  const payload = readT6Payload(rows[0]?.t6);
  // The record must agree with itself: the payload's digest is the one the entry's evidence names.
  const evidence = entry.evidence.find((ref) => ref.kind === T6_SUBJECT_EVIDENCE);
  if (payload === null || evidence?.digest !== payload.subjectDigest || payload.subject.roomId !== roomId) {
    throw new T7ActRefusedError('request_unreadable', 'the open request does not carry a readable typed subject');
  }
  return payload;
}

// ---------------------------------------------------------------------------
// The act

export interface T7ActDeps {
  readonly ledger: Pick<PostgresLedgerStore, 'appendDerived'>;
  readonly journal: Pick<JournalStore, 'inTransaction'>;
  readonly now?: () => Date;
}

export interface T7Decided {
  readonly requestId: string;
  readonly requestEvent: T6Event;
  /** The Builder command the request named: the row's `command_id`. */
  readonly builderCommandId: string;
  readonly journal: AppendedRecord;
}

interface Bound {
  readonly request: LedgerEntry & { readonly event: T6Event };
  readonly payload: T6RequestPayload;
  readonly planHash: string;
  readonly act: T7ActPayload;
}

export async function decideT7(
  deps: T7ActDeps,
  roomId: string,
  request: T7ActRequest,
): Promise<{ readonly appended: Awaited<ReturnType<PostgresLedgerStore['appendDerived']>>; readonly decided: T7Decided | null }> {
  const now = deps.now ?? (() => new Date());
  const eventId = request.eventId ?? `evt_${randomUUID()}`;
  // What the caller supplies that reaches a stored row as itself. The answer
  // is stored as given, so one redaction would change is refused, not altered.
  if (containsCredentialMaterial([request.requestId, request.actualModel, request.executionSurface, eventId])) {
    throw new JournalCredentialMaterialError();
  }
  if (request.answer !== undefined && textNeedsWithholding(request.answer)) {
    throw new JournalCredentialMaterialError();
  }
  let bound: Bound | null = null;
  const attribution = {
    roleId: null,
    actorId: 'founder',
    actualModel: request.actualModel,
    executionSurface: request.executionSurface,
  };

  const appended = await deps.ledger.appendDerived<T7Decided>(roomId, {
    build: async (client, current) => {
      // INV-4: an event id already applied replays, whatever the room's state
      // now. The event is the caller's as sent; the reducer answers replay and
      // the route checks the applied entry is this act.
      if (current.appliedEventIds.includes(eventId)) {
        return {
          eventId,
          event: request.decision,
          actor: 'founder',
          attribution,
          scope: { roomId, repo: '', paths: [] },
          evidence: [],
          occurredAt: now().toISOString(),
          facts: { boundRequestId: request.requestId },
        } as LifecycleEvent;
      }
      if (current.state !== 'BLOCKED_ON_FOUNDER') {
        throw new T7ActRefusedError('not_blocked', `the room is in ${current.state}, not BLOCKED_ON_FOUNDER`);
      }
      const open = openRequestEntry(current);
      if (open === null || !isT6Event(open.event)) throw new T7ActRefusedError('no_open_request', 'the room has no open request');
      if (open.eventId !== request.requestId) {
        const earlier = current.entries.some((entry) => entry.transition === 'T6' && entry.eventId === request.requestId);
        throw earlier
          ? new T7ActRefusedError('request_already_answered', 'that request was answered; it is not the room’s open request')
          : new T7ActRefusedError('request_not_open', 'that is not the room’s open request');
      }
      const payload = await readOpenPayload(client as unknown as PayloadReader, roomId, open);
      if (payload.subjectDigest !== request.subjectDigest) {
        throw new T7ActRefusedError('subject_digest_mismatch', 'the subject digest is not the one the open request recorded');
      }
      const requestEvent = open.event;
      if (!answers(request.decision, requestEvent)) {
        throw new T7ActRefusedError('decision_does_not_answer', `${request.decision} does not answer ${requestEvent}`);
      }
      if (request.decision === 'ceiling.raised') {
        const subject = payload.subject;
        if (subject.subjectType !== 'ceiling' || BigInt(request.newTokenCeiling as string) <= BigInt(subject.tokenCeiling)) {
          throw new T7ActRefusedError('ceiling_not_raised', 'the new ceiling does not exceed the one the request recorded');
        }
      }
      const planHash = approvedPlanHash(current);
      if (planHash === null) throw new T7ActRefusedError('no_approved_plan', 'the room holds no T5 plan');

      let act: T7ActPayload = { requestId: open.eventId, subjectDigest: payload.subjectDigest };
      const evidence = [{ kind: T6_SUBJECT_EVIDENCE, ref: open.eventId, digest: payload.subjectDigest }];
      if (request.decision === 'decision.answered') {
        const text = request.answer as string;
        const digest = answerDigest({ requestRef: { roomId, eventId: open.eventId }, text });
        act = { ...act, answer: text, answerDigest: digest };
        evidence.push({ kind: T7_ANSWER_EVIDENCE, ref: eventId, digest });
      }
      if (request.decision === 'ceiling.raised') act = { ...act, newTokenCeiling: request.newTokenCeiling as string };
      bound = { request: open as LedgerEntry & { readonly event: T6Event }, payload, planHash, act };
      return {
        eventId,
        event: request.decision,
        actor: 'founder',
        attribution,
        scope: { roomId, repo: open.scope.repo, paths: [...open.scope.paths] },
        evidence,
        occurredAt: now().toISOString(),
        // Derived: the open request's id, checked above (G7).
        facts: { boundRequestId: open.eventId },
        [T7_PAYLOAD_MEMBER]: act,
      } as LifecycleEvent;
    },
    afterTransition: async (client, { entry }) => {
      if (bound === null) throw new Error('a T7 transition was accepted without its request bound');
      const b: Bound = bound;
      const journal = await deps.journal.inTransaction(client).appendDecision({
        // T7-COMMAND-ID B1: from the request's lifecycle entry, never from the caller.
        commandId: b.payload.builderCommandId,
        decision: request.decision,
        recordedState: entry.fromState,
        planHash: b.planHash,
        authorizationRef: PLAN_DECISION_AUTHORIZATION_REF,
        lifecycleEventRef: { roomId, eventId: entry.eventId },
        requestRef: { roomId, eventId: b.request.eventId },
        subjectDigest: b.payload.subjectDigest,
        ...(b.act.answerDigest === undefined ? {} : { answerDigest: b.act.answerDigest }),
        ...(b.act.newTokenCeiling === undefined ? {} : { newTokenCeiling: b.act.newTokenCeiling }),
      });
      return { requestId: b.request.eventId, requestEvent: b.request.event, builderCommandId: b.payload.builderCommandId, journal };
    },
  });
  return { appended, decided: appended.after };
}

// ---------------------------------------------------------------------------
// The routes

export interface T7ActRouteDeps extends T7ActDeps {
  /** `null` when `PHASE3_ADJUDICATION_TOKEN` is unset: the act route refuses. */
  readonly requireAdjudicationToken: RequestHandler | null;
  readonly requireLeader: RequestHandler;
  /** The control plane's API-token guard, for the read route. */
  readonly requireToken: RequestHandler;
  readonly reader: {
    loadRoom(roomId: string): Promise<{ readonly exists: boolean; readonly state: LedgerState }>;
    /** Reads the request's stored payload outside any transaction. */
    readonly payloads: PayloadReader;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function t7ActRouter(deps: T7ActRouteDeps): Router {
  const router = Router();
  const json = express.json({ limit: T7_ACT_BODY_LIMIT });
  const disabled: RequestHandler = (_req, res) => {
    res.status(503).json({ error: 't7_act_disabled' });
  };

  router.post(
    '/control-plane/rooms/:roomId/t7',
    deps.requireAdjudicationToken ?? disabled,
    json,
    deps.requireLeader,
    asyncRoute(async (req, res) => {
      const roomId = String(req.params['roomId'] ?? '');
      if (!UUID_RE.test(roomId)) {
        res.status(400).json({ error: 'invalid_request', message: 'roomId must be a lowercase UUID' });
        return;
      }
      const parsed = validateT7ActBody(req.body);
      if (!parsed.ok) {
        res.status(parsed.status).json({ error: parsed.error, message: parsed.message });
        return;
      }
      try {
        const { appended, decided } = await decideT7(deps, roomId, parsed.value);
        const result = appended.result;
        if (!result.ok && result.outcome === 'not_leader') {
          res.status(503).json({ error: 'not_leader' });
          return;
        }
        if (!result.ok) {
          res.status(409).json({ roomId, outcome: 'rejected', code: result.code, reason: result.reason, snapshot: snapshot(result.state) });
          return;
        }
        if (result.outcome === 'replay') {
          // A replay is this act again only if the entry applied under that
          // id IS this act on this request.
          const entry = result.entry;
          const sameRequest = entry?.evidence.some((ref) => ref.kind === T6_SUBJECT_EVIDENCE && ref.ref === parsed.value.requestId);
          if (entry?.event !== parsed.value.decision || sameRequest !== true) {
            res.status(409).json({ error: 'event_id_in_use' });
            return;
          }
          res.status(200).json({ roomId, outcome: 'replay', eventId: appended.event.eventId, snapshot: snapshot(result.state) });
          return;
        }
        if (result.outcome !== 'transition' || decided === null) {
          throw new Error('a T7 act produced neither a transition nor a refusal');
        }
        res.status(201).json({
          roomId,
          outcome: 'transition',
          decision: parsed.value.decision,
          eventId: appended.event.eventId,
          seq: result.seq,
          requestId: decided.requestId,
          builderCommandId: decided.builderCommandId,
          journal: { seq: decided.journal.seq, chainHash: decided.journal.chainHash },
          snapshot: snapshot(result.state),
        });
      } catch (error) {
        if (!answerActFailure(res, error)) throw error;
      }
    }),
  );

  router.get(
    '/control-plane/rooms/:roomId/t6-request',
    deps.requireToken,
    asyncRoute(async (req, res) => {
      const roomId = String(req.params['roomId'] ?? '');
      if (!UUID_RE.test(roomId)) {
        res.status(400).json({ error: 'invalid_request', message: 'roomId must be a lowercase UUID' });
        return;
      }
      const room = await deps.reader.loadRoom(roomId);
      if (!room.exists) {
        res.status(404).json({ error: 'room_not_found' });
        return;
      }
      const open = room.state.state === 'BLOCKED_ON_FOUNDER' ? openRequestEntry(room.state) : null;
      if (open === null || !isT6Event(open.event)) {
        res.status(404).json({ error: 'no_open_request', state: room.state.state });
        return;
      }
      try {
        const payload = await readOpenPayload(deps.reader.payloads, roomId, open);
        res.status(200).json({
          roomId,
          requestId: open.eventId,
          event: open.event,
          subject: payload.subject,
          subjectDigest: payload.subjectDigest,
          builderCommandId: payload.builderCommandId,
          recordedAt: open.occurredAt,
        });
      } catch (error) {
        if (error instanceof T7ActRefusedError) {
          res.status(409).json({ error: error.code });
          return;
        }
        throw error;
      }
    }),
  );
  return router;
}

function answerActFailure(res: Response, error: unknown): boolean {
  if (error instanceof T7ActRefusedError) {
    res.status(409).json({ error: error.code, message: error.reason });
    return true;
  }
  if (error instanceof JournalSequenceError) {
    res.status(409).json({ error: 'journal_sequence_violation', message: error.reason });
    return true;
  }
  if (error instanceof JournalLifecycleReferenceError) {
    res.status(409).json({ error: 'journal_lifecycle_reference', message: error.reason });
    return true;
  }
  if (error instanceof JournalCredentialMaterialError) {
    res.status(400).json({ error: 'credential_material' });
    return true;
  }
  if (error instanceof JournalRuntimeNotAuthorizedError) {
    res.status(503).json({ error: 'journal_runtime_not_authorized' });
    return true;
  }
  if (error instanceof JournalStoreUnavailableError) {
    res.status(503).json({ error: 'journal_store_unavailable' });
    return true;
  }
  return false;
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res).catch(next);
  };
}
