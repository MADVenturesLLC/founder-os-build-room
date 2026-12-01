/**
 * T6: a request for the Founder, recorded at the control plane — Phase 5
 * build step 3 (FOUNDER-AUTHORIZATION-20261116-BR-PHASE5, B3 step 3;
 * FOUNDER-ACT-20261201-BR-PHASE5-STEP3, B3), as
 * FOUNDER-RULING-20261117-BR-JOURNAL-PHASE5 Part C sets it (contract §7.7).
 *
 * `decision.requested`, `command.queued` and `ceiling.exceeded` move a room
 * from BUILDING to BLOCKED_ON_FOUNDER, guarded by G6 (typed subject bound).
 * This is their governed path, and the only one: the generic event route
 * refuses all three (`governed-events.ts`, ruling F1). The Gateway proposes
 * `decision.requested`, for the Builder, and `command.queued`; the control
 * plane decides and records them, and records `ceiling.exceeded` itself
 * (C3). The Gateway's signed proposal and the dispatch admission that finds
 * an exceeded ceiling call this function; neither exists until later work
 * (the Gateway side in this step's Gateway change, the admission in step 4).
 *
 * Nothing a caller asserts becomes a guard fact or a stored digest. Under the
 * room lock, before the reducer sees anything, the control plane refuses a
 * request (writing nothing, C3) when:
 *
 *   - the room is not in BUILDING, or has no runtime room binding;
 *   - a Gateway-proposed request's Gateway or runtime room is not the room's
 *     binding, or a `ceiling.exceeded` names a proposer at all;
 *   - the subject is not of the event's type, or names another room;
 *   - the Builder command the subject names is not the room's own unfinished
 *     command: journaled as a Builder command (`builder.invoke`) for this
 *     room, and still `pending` (neither completed, failed nor unresolved).
 *
 * Each free-text field of the subject is carried exactly as given, or
 * withheld whole (`withholdSubject`, spec (f)), and the digest is formed from
 * the bytes as carried, whatever the proposer sent: withholding runs before
 * the bytes are formed (C2), and the digest the Founder's T7 act must name is
 * the control plane's. The entry's event id is the request id (C2).
 * `typedSubjectBound` is set only after every check above holds.
 *
 * A T6 request is not a journal record (C4): nothing is journaled here. The
 * chain covers it through the T7 act that answers it (`t7-act.ts`).
 */

import type { PoolClient } from 'pg';
import { eventSpec, isCanonicalUuid, isRuntimeRoomId } from '../../contracts/src/index.js';
import { snapshot, type LedgerState, type LifecycleEvent } from '../../ledger/src/index.js';
import { BUILDER_COMMAND_KIND, subjectDigest, withholdSubject, type TypedSubject } from '../../journal/src/index.js';
import type { PostgresLedgerStore } from './store.js';
import { JournalCredentialMaterialError, type JournalTransaction } from './journal-store.js';
import type { DispatcherAttribution } from './planner-loop.js';
import { approvedPlanHash } from './runtime-room-binding.js';
import {
  T6_PAYLOAD_MEMBER,
  T6_SUBJECT_EVIDENCE,
  T6_SUBJECT_TYPE,
  isT6Event,
  type T6Event,
  type T6Proposer,
  type T6RequestPayload,
} from './t6-t7-events.js';

export type T6RefusalCode =
  | 'invalid_request'
  | 'invalid_subject'
  | 'not_building'
  | 'not_bound'
  | 'not_the_binding'
  | 'subject_type_mismatch'
  | 'subject_room_mismatch'
  | 'not_the_room_command'
  | 'command_finished'
  | 'no_approved_plan'
  | 'ledger_refused';

export class T6RequestRefusedError extends Error {
  constructor(
    readonly code: T6RefusalCode,
    readonly reason: string,
  ) {
    super(`T6 request refused (${code}): ${reason}`);
    this.name = 'T6RequestRefusedError';
  }
}

export interface T6RequestDeps {
  readonly ledger: Pick<PostgresLedgerStore, 'appendDerived'>;
  readonly journal: { inTransaction(client: PoolClient): Pick<JournalTransaction, 'commandHistory'> };
  /** The control plane's own attribution: it records every T6 entry, whoever proposed it. */
  readonly dispatcher: DispatcherAttribution;
  readonly mintEventId: () => string;
  readonly now: () => Date;
}

export interface T6Request {
  readonly roomId: string;
  readonly event: T6Event;
  /** As proposed. Redacted here before its digest is formed. */
  readonly subject: TypedSubject;
  /** Required for `decision.requested` and `command.queued`; never present on `ceiling.exceeded`. */
  readonly proposer?: T6Proposer;
}

export type T6Outcome =
  | {
      readonly kind: 'recorded';
      /** The lifecycle entry's event id: the request id T7's guard binds to (C2). */
      readonly requestId: string;
      readonly subjectDigest: string;
      readonly lifecycleSeq: number;
      readonly snapshot: ReturnType<typeof snapshot>;
    }
  | { readonly kind: 'refused'; readonly code: T6RefusalCode; readonly reason: string }
  | { readonly kind: 'interrupted'; readonly committed: boolean };

const GATEWAY_PROPOSED: ReadonlySet<T6Event> = new Set<T6Event>(['decision.requested', 'command.queued']);

/** Shape checks that need no state: the event, the proposer's ids, the subject withheld where it must be and hashed. */
function prepare(request: T6Request): { readonly subject: TypedSubject; readonly digest: string } {
  if (!isCanonicalUuid(request.roomId)) throw new T6RequestRefusedError('invalid_request', 'the room id is not a canonical UUID');
  if (!isT6Event(request.event)) throw new T6RequestRefusedError('invalid_request', 'the event is not a T6 event');
  if (GATEWAY_PROPOSED.has(request.event)) {
    const proposer = request.proposer;
    if (proposer === undefined) {
      throw new T6RequestRefusedError('invalid_request', `${request.event} is proposed by the room's Gateway, which this request does not name`);
    }
    if (!isCanonicalUuid(proposer.gatewayId)) throw new T6RequestRefusedError('invalid_request', 'the Gateway id is not a canonical UUID');
    if (!isRuntimeRoomId(proposer.runtimeRoomId)) {
      throw new T6RequestRefusedError('invalid_request', 'the runtime room id is not room- and a canonical UUID');
    }
  } else if (request.proposer !== undefined) {
    throw new T6RequestRefusedError('invalid_request', 'ceiling.exceeded is recorded by the control plane itself, never proposed');
  }
  const expectedType = T6_SUBJECT_TYPE[request.event];
  if (request.subject?.subjectType !== expectedType) {
    throw new T6RequestRefusedError('subject_type_mismatch', `${request.event} carries a ${expectedType} subject`);
  }
  let subject: TypedSubject;
  let digest: string;
  try {
    subject = withholdSubject(request.subject);
    digest = subjectDigest(subject);
  } catch (error) {
    // The encoder's reasons name fields and rules, never a value.
    throw new T6RequestRefusedError('invalid_subject', error instanceof Error ? error.message : 'the subject does not encode');
  }
  if (subject.roomId !== request.roomId) {
    throw new T6RequestRefusedError('subject_room_mismatch', 'the subject names another room');
  }
  return { subject, digest };
}

/** The latest T5 entry's scope: the approved plan's repository and scope paths. */
function approvedScope(state: LedgerState): LifecycleEvent['scope'] | null {
  for (let i = state.entries.length - 1; i >= 0; i -= 1) {
    const entry = state.entries[i];
    if (entry?.transition === 'T5') return entry.scope;
  }
  return null;
}

async function requireRoomCommand(
  deps: T6RequestDeps,
  client: PoolClient,
  roomId: string,
  commandId: string,
): Promise<void> {
  const history = await deps.journal.inTransaction(client).commandHistory(commandId);
  const first = history.entries[0]?.decoded;
  if (
    history.state === null
    || first === undefined
    || first.recordClass !== 'command'
    || first.row.eventType !== 'journaled'
    || first.row.commandEnvelope?.commandKind !== BUILDER_COMMAND_KIND
    || first.row.roomId !== roomId
  ) {
    throw new T6RequestRefusedError('not_the_room_command', "the subject's command is not a Builder command journaled for this room");
  }
  if (history.state.outcome !== 'pending') {
    throw new T6RequestRefusedError('command_finished', `the subject's Builder command is ${history.state.outcome}, not unfinished`);
  }
}

/**
 * Record a T6 request. Returns `refused` with nothing written when any check
 * fails, `interrupted` when the leader fence ended the transaction.
 */
export async function recordT6Request(deps: T6RequestDeps, request: T6Request): Promise<T6Outcome> {
  try {
    const { subject, digest } = prepare(request);
    const { roomId, event } = request;
    const eventId = deps.mintEventId();
    const appended = await deps.ledger.appendDerived<null>(roomId, {
      build: async (client, current): Promise<LifecycleEvent> => {
        if (current.state !== 'BUILDING') {
          throw new T6RequestRefusedError('not_building', `the room is in ${current.state}, not BUILDING`);
        }
        const binding = current.binding;
        if (binding === null) throw new T6RequestRefusedError('not_bound', 'the room has no runtime room binding');
        if (request.proposer !== undefined) {
          if (request.proposer.gatewayId !== binding.gatewayId || request.proposer.runtimeRoomId !== binding.runtimeRoomId) {
            throw new T6RequestRefusedError('not_the_binding', "the proposing Gateway or runtime room is not the room's binding");
          }
        }
        await requireRoomCommand(deps, client, roomId, subject.commandId);
        const scope = approvedScope(current);
        if (scope === null || approvedPlanHash(current) === null) {
          throw new T6RequestRefusedError('no_approved_plan', 'the room holds no T5 plan');
        }
        const payload: T6RequestPayload = {
          subject,
          subjectDigest: digest,
          builderCommandId: subject.commandId,
          ...(request.proposer === undefined
            ? {}
            : { proposer: { gatewayId: request.proposer.gatewayId, runtimeRoomId: request.proposer.runtimeRoomId } }),
        };
        return {
          eventId,
          event,
          actor: eventSpec(event).actor,
          attribution: { ...deps.dispatcher },
          scope: { roomId, repo: scope.repo, paths: [...scope.paths] },
          evidence: [{ kind: T6_SUBJECT_EVIDENCE, ref: subject.commandId, digest }],
          occurredAt: deps.now().toISOString(),
          // Derived: set only once every check above has held (G6).
          facts: { typedSubjectBound: true },
          [T6_PAYLOAD_MEMBER]: payload,
        } as LifecycleEvent;
      },
      // A T6 request journals nothing (C4).
      afterTransition: async () => null,
    });
    const result = appended.result;
    if (!result.ok && result.outcome === 'not_leader') return { kind: 'interrupted', committed: result.committed };
    if (!result.ok) return { kind: 'refused', code: 'ledger_refused', reason: `${result.code}: ${result.reason}` };
    if (result.outcome !== 'transition') {
      // The event id is minted here, so a replay or a pending conjunction is not this request.
      return { kind: 'refused', code: 'ledger_refused', reason: `the ledger answered ${result.outcome}, not a transition` };
    }
    return { kind: 'recorded', requestId: eventId, subjectDigest: digest, lifecycleSeq: result.seq, snapshot: snapshot(result.state) };
  } catch (error) {
    if (error instanceof T6RequestRefusedError) return { kind: 'refused', code: error.code, reason: error.reason };
    if (error instanceof JournalCredentialMaterialError) {
      return { kind: 'refused', code: 'invalid_subject', reason: 'the subject carries credential material' };
    }
    throw error;
  }
}

/** The ceiling figures the dispatch admission reports when a room's token ceiling would be exceeded. */
export interface CeilingFigures {
  readonly builderCommandId: string;
  readonly tokenCeiling: string;
  readonly tokensSpent: string;
  readonly tokensReserved: string;
  readonly tokensRequested: string;
}

/**
 * `ceiling.exceeded`, recorded by the control plane itself (C3): the room's
 * per-room token ceiling would be exceeded by the Builder command named. Its
 * caller is the dispatch admission of step 4.
 */
export async function recordCeilingExceeded(deps: T6RequestDeps, roomId: string, figures: CeilingFigures): Promise<T6Outcome> {
  return recordT6Request(deps, {
    roomId,
    event: 'ceiling.exceeded',
    subject: {
      subjectType: 'ceiling',
      roomId,
      commandId: figures.builderCommandId,
      tokenCeiling: figures.tokenCeiling,
      tokensSpent: figures.tokensSpent,
      tokensReserved: figures.tokensReserved,
      tokensRequested: figures.tokensRequested,
    },
  });
}
