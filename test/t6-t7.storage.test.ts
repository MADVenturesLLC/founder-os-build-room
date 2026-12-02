/**
 * T6 requests and the Founder's T7 acts end to end on PostgreSQL, over a
 * genuine `br_app_runtime` LOGIN: the real ledger store and journal store,
 * one room per case driven to BUILDING with a T5 PlanDoc digest and bound to
 * a runtime room through the governed binding path, its first Builder
 * command journaled with the binding.
 *
 * FIXTURE: an exclusively owned disposable PostgreSQL instance
 * (`test/support/owned-postgres.ts`) with the full canonical sequence.
 * `TEST_DATABASE_URL` is only the run gate.
 *
 * What is proven (FOUNDER-RULING-20261117-BR-JOURNAL-PHASE5 C2 to C7, C9;
 * FOUNDER-RULING-20261117-BR-T7-COMMAND-ID B1, B2):
 *   - a T6 request moves BUILDING to BLOCKED_ON_FOUNDER, stores the subject
 *     as the control plane carries it (each free-text field as given, or
 *     withheld whole) with the digest of those bytes, and journals nothing
 *     (C4);
 *   - every T6 refusal of C3 writes nothing, not even a rejection row;
 *   - a T7 act moves the room back to BUILDING and commits one BRJ:d:2
 *     decision row with it, whose `command_id` is the request's Builder
 *     command, naming the request and its digest, and the plan T5 bound;
 *   - every T7 refusal of C6 and C7 writes nothing; two concurrent acts on
 *     one request commit one; an event id replays;
 *   - the journal store refuses a T7 row whose digest, command or request is
 *     not its T6 entry's, and the transition rolls back with it (§1.4);
 *   - cycles repeat, of all three request types, and verify() holds over
 *     everything the suite wrote;
 *   - the two routes, behind their credentials, through the server's fenced append.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pgDefault from 'pg';
import type { Client as PgClient, Pool as PgPool, PoolClient } from 'pg';
import { destroyOwnedInstance, resolveServerBinaries, startOwnedInstance, type OwnedInstance } from './support/owned-postgres.js';
import { PostgresLedgerStore } from '../packages/control-plane/src/store.js';
import { JournalCredentialMaterialError, JournalLifecycleReferenceError, JournalStore } from '../packages/control-plane/src/journal-store.js';
import {
  bindFirstBuilderCommand,
  journalLaterBuilderCommand,
  type BuilderCommandRequest,
  type RuntimeRoomBindingDeps,
} from '../packages/control-plane/src/runtime-room-binding.js';
import { recordCeilingExceeded, recordT6Request, type T6Outcome, type T6RefusalCode, type T6Request, type T6RequestDeps } from '../packages/control-plane/src/t6-request.js';
import { T7ActRefusedError, decideT7, type T7ActDeps, type T7ActRequest, type T7RefusalCode } from '../packages/control-plane/src/t7-act.js';
import { PLAN_DECISION_AUTHORIZATION_REF } from '../packages/control-plane/src/plan-decision.js';
import { loadConfig } from '../packages/control-plane/src/config.js';
import { createServer } from '../packages/control-plane/src/server.js';
import { createGatewaySurface } from '../packages/control-plane/src/gateway/index.js';
import { ScriptedClock, primeClockGate } from '../packages/control-plane/src/gateway/clock.js';
import {
  BUILDER_COMMAND_KIND,
  SPEC_ID_D2,
  answerDigest,
  decodeJournalRow,
  journalRowSpec,
  WITHHELD_TEXT,
  subjectDigest,
  withholdSubject,
  type DecisionRecordRowV2,
  type TypedSubject,
} from '../packages/journal/src/index.js';
import type { EventName, EvidenceRef } from '../packages/contracts/src/index.js';
import type { LifecycleEvent } from '../packages/ledger/src/index.js';
import { makeEvent } from './helpers.js';
import { closeServer } from './support/close-server.js';

const { Client, Pool } = pgDefault;

const BINS = resolveServerBinaries();
const RUN_GATE = process.env['TEST_DATABASE_URL'];
const SKIP_REASON =
  BINS === undefined
    ? 'PostgreSQL server binaries not resolvable — the T6/T7 suite did not run (set BUILDROOM_TEST_PG_BINDIR)'
    : RUN_GATE === undefined || RUN_GATE.trim() === ''
      ? 'TEST_DATABASE_URL is not set — the storage suite did not run'
      : false;

const DATABASE = 'br_t6_t7';
const NOW = new Date('2026-12-01T06:00:00.000Z');
const now = (): Date => NOW;

let instance: OwnedInstance | undefined;
let admin: PgClient | undefined;
let runtimePool: PgPool | undefined;
let ledger: PostgresLedgerStore | undefined;
let journal: JournalStore | undefined;

before(async () => {
  if (SKIP_REASON !== false) return;
  instance = await startOwnedInstance(BINS!);
  const boot = new Client({ host: '127.0.0.1', port: instance.port, user: 'postgres', database: 'postgres' });
  await boot.connect();
  await boot.query(`CREATE DATABASE ${DATABASE}`);
  await boot.end();
  admin = new Client({ host: '127.0.0.1', port: instance.port, user: 'postgres', database: DATABASE });
  await admin.connect();
  const { migrate } = await import('../packages/control-plane/src/migrations.js');
  const migrator = new Pool({ host: '127.0.0.1', port: instance.port, user: 'postgres', database: DATABASE, max: 1 });
  try {
    const result = await migrate(migrator);
    assert.equal(result.applied.at(-1), '0011_phase5_binding');
  } finally {
    await migrator.end();
  }
  const password = randomBytes(24).toString('base64url');
  await admin.query(`ALTER ROLE br_app_runtime PASSWORD '${password.replace(/'/g, "''")}'`);
  runtimePool = new Pool({ host: '127.0.0.1', port: instance.port, user: 'br_app_runtime', password, database: DATABASE, max: 8 });
  ledger = new PostgresLedgerStore(runtimePool);
  journal = new JournalStore(runtimePool, { now });
});

after(async () => {
  await runtimePool?.end().catch(() => undefined);
  await admin?.end().catch(() => undefined);
  destroyOwnedInstance(instance);
});

/* ---------------- fixtures ---------------- */

const REPO = 'example-org/example-repo';
const DISPATCHER = {
  roleId: 'builder',
  actorId: 'control-plane:test/t6-t7',
  actualModel: 'n/a (control-plane act)',
  executionSurface: 'claude-code',
} as const;
const FOUNDER_SURFACE = { actualModel: 'n/a (human Founder decision)', executionSurface: 'claude-code' } as const;
const TO_BUILDING: readonly EventName[] = ['scope.captured', 'task.dispatched.planner', 'plan.submitted', 'plan.approved'];

const hex64 = (): string => randomBytes(32).toString('hex');
const newCommandId = (): string => `cmd_${randomBytes(12).toString('hex')}`;

function builderCommand(): BuilderCommandRequest {
  return {
    commandKind: BUILDER_COMMAND_KIND,
    argv: ['--plan', 'approved'],
    actorId: 'session:test/t6-t7',
    roleId: 'builder',
    authorizationRef: 'HO-20261201-t6-t7-test',
    repository: REPO,
    scopeRef: 'scope/t6-t7',
    intendedProvider: 'example-provider',
    intendedModel: 'example-model',
    intendedSurface: 'example-builder-surface',
    commandId: newCommandId(),
  };
}

interface Room {
  readonly roomId: string;
  readonly planHash: string;
  readonly gatewayId: string;
  readonly runtimeRoomId: string;
  readonly commandId: string;
}

async function buildingRoom(): Promise<{ roomId: string; planHash: string }> {
  const roomId = randomUUID();
  const planHash = hex64();
  await ledger!.createRoom(roomId);
  const plandoc: readonly EvidenceRef[] = [{ kind: 'plandoc', ref: 'cmd_plan_fixture', digest: planHash }];
  for (const name of TO_BUILDING) {
    const result = await ledger!.append(roomId, makeEvent(name, name === 'plan.approved' ? { evidence: plandoc } : {}));
    assert.ok(result.ok && result.outcome === 'transition', `${name}: ${JSON.stringify(result)}`);
  }
  return { roomId, planHash };
}

/** A room in BUILDING, bound to a runtime room, with its first Builder command journaled. */
async function boundRoom(): Promise<Room> {
  const { roomId, planHash } = await buildingRoom();
  const gatewayId = randomUUID();
  const runtimeRoomId = `room-${randomUUID()}`;
  const command = builderCommand();
  const deps: RuntimeRoomBindingDeps = {
    ledger: ledger!,
    journal: journal!,
    gateways: { deriveGatewayEnrolledAndLive: async (_client: PoolClient, id: string) => id === gatewayId },
    rooms: { mintedFor: (g, r) => (g === gatewayId && r === roomId ? [runtimeRoomId] : []), cancelMintsFor: () => 0 },
    dispatcher: { ...DISPATCHER },
    mintEventId: () => `evt-bind-${randomUUID()}`,
    now,
  };
  const bound = await bindFirstBuilderCommand(deps, { roomId, gatewayId, runtimeRoomId, command });
  assert.equal(bound.kind, 'bound', JSON.stringify(bound));
  return { roomId, planHash, gatewayId, runtimeRoomId, commandId: command.commandId };
}

const t6Deps = (): T6RequestDeps => ({
  ledger: ledger!,
  journal: journal!,
  dispatcher: { ...DISPATCHER },
  mintEventId: () => `evt_t6_${randomUUID()}`,
  now,
});
const t7Deps = (): T7ActDeps => ({ ledger: ledger!, journal: journal!, now });

function decisionSubject(room: Room, summary = 'a write outside the approved scope: docs/notes.md'): TypedSubject {
  return { subjectType: 'decision', roomId: room.roomId, commandId: room.commandId, reason: 'MATERIAL_PLAN_DRIFT', summary, paths: ['docs/notes.md'] };
}

function commandSubject(room: Room, commandText = 'git commit -m step-3'): TypedSubject {
  return { subjectType: 'command', roomId: room.roomId, commandId: room.commandId, actionKind: 'shell', category: 'git', commandText };
}

function ceilingFigures(room: Room, tokenCeiling = '100000') {
  return { builderCommandId: room.commandId, tokenCeiling, tokensSpent: '99000', tokensReserved: '500', tokensRequested: '4000' };
}

function proposerOf(room: Room) {
  return { gatewayId: room.gatewayId, runtimeRoomId: room.runtimeRoomId };
}

async function requestDecision(room: Room, subject: TypedSubject = decisionSubject(room)): Promise<{ requestId: string; subjectDigest: string }> {
  const outcome = await recordT6Request(t6Deps(), { roomId: room.roomId, event: 'decision.requested', subject, proposer: proposerOf(room) });
  return recorded(outcome);
}

function recorded(outcome: T6Outcome): { requestId: string; subjectDigest: string } {
  assert.equal(outcome.kind, 'recorded', JSON.stringify(outcome));
  if (outcome.kind !== 'recorded') throw new Error('unreachable');
  return { requestId: outcome.requestId, subjectDigest: outcome.subjectDigest };
}

async function roomState(roomId: string): Promise<string> {
  return (await ledger!.loadRoom(roomId)).state.state;
}

interface Footprint {
  readonly lifecycleRows: number;
  readonly journalHead: string;
}

async function footprint(roomId: string): Promise<Footprint> {
  const events = await admin!.query<{ n: string }>('SELECT count(*)::text AS n FROM build_room_events WHERE room_id = $1', [roomId]);
  const head = await admin!.query<{ seq: string }>('SELECT seq::text AS seq FROM command_journal_chain_head WHERE head_id = 1');
  return { lifecycleRows: Number(events.rows[0]!.n), journalHead: head.rows[0]!.seq };
}

async function storedMember(roomId: string, eventId: string, member: 't6' | 't7'): Promise<Record<string, unknown> | null> {
  const { rows } = await admin!.query<{ m: Record<string, unknown> | null }>(
    `SELECT payload->'${member}' AS m FROM build_room_events WHERE room_id = $1 AND event_id = $2`,
    [roomId, eventId],
  );
  return rows[0]?.m ?? null;
}

async function decisionRows(commandId: string): Promise<Array<{ spec: string; row: DecisionRecordRowV2 }>> {
  const { rows } = await admin!.query<{ row_bytes: Buffer }>(
    "SELECT row_bytes FROM command_journal_events WHERE command_id = $1 AND record_class = 'decision' ORDER BY seq",
    [commandId],
  );
  return rows.map((stored) => {
    const bytes = new Uint8Array(stored.row_bytes);
    const decoded = decodeJournalRow(bytes);
    assert.equal(decoded.recordClass, 'decision');
    if (decoded.recordClass !== 'decision') throw new Error('unreachable');
    return { spec: journalRowSpec(bytes), row: decoded.row };
  });
}

async function act(roomId: string, request: Omit<T7ActRequest, 'actualModel' | 'executionSurface'>) {
  const { appended, decided } = await decideT7(t7Deps(), roomId, { ...request, ...FOUNDER_SURFACE } as T7ActRequest);
  assert.ok(appended.result.ok && appended.result.outcome === 'transition', JSON.stringify(appended.result));
  assert.ok(decided !== null);
  return { appended, decided };
}

async function t6RefusedWith(request: T6Request, code: T6RefusalCode): Promise<void> {
  const before = await footprint(request.roomId);
  const outcome = await recordT6Request(t6Deps(), request);
  assert.equal(outcome.kind, 'refused', JSON.stringify(outcome));
  if (outcome.kind === 'refused') assert.equal(outcome.code, code, outcome.reason);
  assert.deepEqual(await footprint(request.roomId), before, `${code} wrote nothing`);
}

async function t7RefusedWith(roomId: string, request: Omit<T7ActRequest, 'actualModel' | 'executionSurface'>, code: T7RefusalCode): Promise<void> {
  const before = await footprint(roomId);
  await assert.rejects(
    decideT7(t7Deps(), roomId, { ...request, ...FOUNDER_SURFACE } as T7ActRequest),
    (error: unknown) => error instanceof T7ActRefusedError && error.code === code,
    code,
  );
  assert.deepEqual(await footprint(roomId), before, `${code} wrote nothing`);
}

async function assertVerified(): Promise<void> {
  const verdict = await journal!.verify();
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
}

/* ---------------- T6 ---------------- */

describe('T6 — a request is recorded at the control plane (journal ruling C2 to C4)', { skip: SKIP_REASON }, () => {
  it('decision.requested moves BUILDING to BLOCKED_ON_FOUNDER, stores the subject as carried and its digest, and journals nothing', async () => {
    const room = await boundRoom();
    const before = await footprint(room.roomId);
    const proposed = decisionSubject(room, 'it ran deploy --password hunter2hunter2 against docs/notes.md');
    const { requestId, subjectDigest: digest } = await requestDecision(room, proposed);

    assert.equal(await roomState(room.roomId), 'BLOCKED_ON_FOUNDER');
    const carried = withholdSubject(proposed);
    assert.ok(carried.subjectType === 'decision' && carried.summary === WITHHELD_TEXT, 'the summary is withheld whole');
    assert.equal(digest, subjectDigest(carried), 'the digest is of the subject as the control plane carries it');
    const stored = await storedMember(room.roomId, requestId, 't6');
    assert.deepEqual(stored, { subject: carried, subjectDigest: digest, builderCommandId: room.commandId, proposer: proposerOf(room) });
    assert.ok(!JSON.stringify(stored).includes('hunter2'), 'the secret never reaches the record');
    const entry = (await ledger!.loadRoom(room.roomId)).state.entries.at(-1)!;
    assert.equal(entry.transition, 'T6');
    assert.equal(entry.eventId, requestId, 'the entry event id is the request id');
    assert.equal(entry.actor, 'agent.builder');
    assert.deepEqual(entry.evidence, [{ kind: 't6_subject', ref: room.commandId, digest }]);
    const after = await footprint(room.roomId);
    assert.equal(after.lifecycleRows, before.lifecycleRows + 1);
    assert.equal(after.journalHead, before.journalHead, 'a T6 request is not a journal record (C4)');
  });

  it('command.queued is the Gateway actor and ceiling.exceeded the system actor', async () => {
    const queued = await boundRoom();
    const q = recorded(await recordT6Request(t6Deps(), { roomId: queued.roomId, event: 'command.queued', subject: commandSubject(queued), proposer: proposerOf(queued) }));
    assert.equal((await ledger!.loadRoom(queued.roomId)).state.entries.at(-1)!.actor, 'gateway');
    assert.equal((await storedMember(queued.roomId, q.requestId, 't6'))!['builderCommandId'], queued.commandId);

    const ceiling = await boundRoom();
    const c = recorded(await recordCeilingExceeded(t6Deps(), ceiling.roomId, ceilingFigures(ceiling)));
    const entry = (await ledger!.loadRoom(ceiling.roomId)).state.entries.at(-1)!;
    assert.equal(entry.actor, 'system');
    assert.equal(entry.eventId, c.requestId);
    assert.equal((await storedMember(ceiling.roomId, c.requestId, 't6'))!['proposer'], undefined, 'the control plane records it, nobody proposes it');
  });

  it('every refusal of C3 writes nothing, not even a rejection row', async () => {
    const room = await boundRoom();
    const other = await boundRoom();
    const proposer = proposerOf(room);
    await t6RefusedWith(
      { roomId: room.roomId, event: 'decision.requested', subject: decisionSubject(room), proposer: { ...proposer, gatewayId: randomUUID() } },
      'not_the_binding',
    );
    await t6RefusedWith(
      { roomId: room.roomId, event: 'decision.requested', subject: decisionSubject(room), proposer: { ...proposer, runtimeRoomId: other.runtimeRoomId } },
      'not_the_binding',
    );
    await t6RefusedWith({ roomId: room.roomId, event: 'command.queued', subject: commandSubject(room) }, 'invalid_request');
    await t6RefusedWith(
      {
        roomId: room.roomId,
        event: 'ceiling.exceeded',
        subject: { subjectType: 'ceiling', roomId: room.roomId, commandId: room.commandId, tokenCeiling: '1', tokensSpent: '1', tokensReserved: '0', tokensRequested: '1' },
        proposer,
      },
      'invalid_request',
    );
    await t6RefusedWith({ roomId: room.roomId, event: 'command.queued', subject: decisionSubject(room), proposer }, 'subject_type_mismatch');
    await t6RefusedWith(
      { roomId: room.roomId, event: 'decision.requested', subject: { ...decisionSubject(room), roomId: other.roomId }, proposer },
      'subject_room_mismatch',
    );
    await t6RefusedWith(
      { roomId: room.roomId, event: 'decision.requested', subject: { ...decisionSubject(room), commandId: newCommandId() }, proposer },
      'not_the_room_command',
    );
    await t6RefusedWith(
      { roomId: room.roomId, event: 'decision.requested', subject: { ...decisionSubject(room), commandId: other.commandId }, proposer },
      'not_the_room_command',
    );
    // The room is still BUILDING after all of that: a valid request is recorded, and then the room is blocked.
    await requestDecision(room);
    await t6RefusedWith({ roomId: room.roomId, event: 'decision.requested', subject: decisionSubject(room), proposer }, 'not_building');

    const unbound = await buildingRoom();
    const phantom: Room = { ...room, roomId: unbound.roomId };
    await t6RefusedWith({ roomId: unbound.roomId, event: 'decision.requested', subject: decisionSubject(phantom), proposer }, 'not_bound');
  });

  it('a Builder command that is no longer pending (here unresolved) raises no request', async () => {
    const room = await boundRoom();
    // An unconfirmed cancel's record, as plan-decision.ts writes it: the command's outcome is now unknown.
    await journal!.appendCommandEvent({ eventType: 'unresolved', commandId: room.commandId, evidenceRefs: ['t6-t7-suite'] });
    const history = await journal!.commandHistory(room.commandId);
    assert.notEqual(history.state?.outcome, 'pending');
    await t6RefusedWith({ roomId: room.roomId, event: 'decision.requested', subject: decisionSubject(room), proposer: proposerOf(room) }, 'command_finished');
  });
});

/* ---------------- T7 ---------------- */

describe('T7 — the Founder\'s act (journal ruling C5 to C7; T7-COMMAND-ID B1)', { skip: SKIP_REASON }, () => {
  it('decision.answered returns the room to BUILDING and commits one BRJ:d:2 row bound to the Builder command', async () => {
    const room = await boundRoom();
    const { requestId, subjectDigest: digest } = await requestDecision(room);
    const answer = 'Keep the change; record it in the plan.\n  Then carry on.';
    const { appended, decided } = await act(room.roomId, { decision: 'decision.answered', requestId, subjectDigest: digest, answer });
    assert.equal(await roomState(room.roomId), 'BUILDING');
    assert.equal(decided.builderCommandId, room.commandId);

    const rows = await decisionRows(room.commandId);
    assert.equal(rows.length, 1);
    const { spec, row } = rows[0]!;
    assert.equal(spec, SPEC_ID_D2);
    const digestOfAnswer = answerDigest({ requestRef: { roomId: room.roomId, eventId: requestId }, text: answer });
    assert.deepEqual(
      { ...row, recordedAt: '', seq: '' },
      {
        seq: '',
        decision: 'decision.answered',
        actorId: 'founder',
        recordedState: 'BLOCKED_ON_FOUNDER',
        planHash: room.planHash,
        authorizationRef: PLAN_DECISION_AUTHORIZATION_REF,
        lifecycleEventRef: { roomId: room.roomId, eventId: appended.event.eventId },
        recordedAt: '',
        requestRef: { roomId: room.roomId, eventId: requestId },
        subjectDigest: digest,
        answerDigest: digestOfAnswer,
      },
    );
    const t7 = await storedMember(room.roomId, appended.event.eventId, 't7');
    assert.deepEqual(t7, { requestId, subjectDigest: digest, answer, answerDigest: digestOfAnswer }, 'the answer is stored exactly as given');
    await assertVerified();
  });

  it('an answer that may carry a secret is refused whole and writes nothing; the room stays blocked', async () => {
    const room = await boundRoom();
    const { requestId, subjectDigest: digest } = await requestDecision(room);
    const before = await footprint(room.roomId);
    await assert.rejects(
      decideT7(t7Deps(), room.roomId, { decision: 'decision.answered', requestId, subjectDigest: digest, answer: 'Proceed. token=abcd1234abcd1234', ...FOUNDER_SURFACE }),
      (error: unknown) => error instanceof JournalCredentialMaterialError,
    );
    assert.deepEqual(await footprint(room.roomId), before, 'the refused answer wrote nothing');
    assert.equal(await roomState(room.roomId), 'BLOCKED_ON_FOUNDER');
    assert.equal((await decisionRows(room.commandId)).length, 0);
    await act(room.roomId, { decision: 'decision.answered', requestId, subjectDigest: digest, answer: 'Proceed.' });
    assert.equal(await roomState(room.roomId), 'BUILDING', 'the same request still takes an answer that carries nothing to withhold');
    await assertVerified();
  });

  it('runs as many cycles as a build needs, of all three request types', async () => {
    const room = await boundRoom();
    const q1 = recorded(await recordT6Request(t6Deps(), { roomId: room.roomId, event: 'command.queued', subject: commandSubject(room), proposer: proposerOf(room) }));
    await act(room.roomId, { decision: 'command.denied', requestId: q1.requestId, subjectDigest: q1.subjectDigest });
    const q2 = recorded(await recordT6Request(t6Deps(), { roomId: room.roomId, event: 'command.queued', subject: commandSubject(room, 'git push origin step-3'), proposer: proposerOf(room) }));
    await act(room.roomId, { decision: 'command.approved', requestId: q2.requestId, subjectDigest: q2.subjectDigest });
    const c = recorded(await recordCeilingExceeded(t6Deps(), room.roomId, ceilingFigures(room)));
    await act(room.roomId, { decision: 'ceiling.raised', requestId: c.requestId, subjectDigest: c.subjectDigest, newTokenCeiling: '150000' });
    const d = await requestDecision(room);
    await act(room.roomId, { decision: 'decision.answered', requestId: d.requestId, subjectDigest: d.subjectDigest, answer: 'Proceed.' });

    assert.equal(await roomState(room.roomId), 'BUILDING');
    const rows = await decisionRows(room.commandId);
    assert.deepEqual(rows.map((r) => r.row.decision), ['command.denied', 'command.approved', 'ceiling.raised', 'decision.answered']);
    assert.ok(rows.every((r) => r.spec === SPEC_ID_D2));
    assert.equal(rows[2]!.row.newTokenCeiling, '150000');
    assert.deepEqual(rows.map((r) => r.row.requestRef?.eventId), [q1.requestId, q2.requestId, c.requestId, d.requestId]);
    await assertVerified();
  });

  it('a later Builder command of the room raises its own requests, and its acts are bound to it', async () => {
    const room = await boundRoom();
    const later = builderCommand();
    const journaled = await journalLaterBuilderCommand({ ledger: ledger!, journal: journal! }, { roomId: room.roomId, command: later });
    assert.equal(journaled.kind, 'journaled', JSON.stringify(journaled));
    const second: Room = { ...room, commandId: later.commandId };
    const r = await requestDecision(second);
    await act(room.roomId, { decision: 'decision.answered', requestId: r.requestId, subjectDigest: r.subjectDigest, answer: 'Yes.' });
    assert.equal((await decisionRows(later.commandId)).length, 1);
    assert.equal((await decisionRows(room.commandId)).length, 0);
  });

  it('every refusal of C6 and C7 writes nothing', async () => {
    const room = await boundRoom();
    await t7RefusedWith(room.roomId, { decision: 'decision.answered', requestId: 'evt_none', subjectDigest: hex64(), answer: 'x' }, 'not_blocked');
    const first = await requestDecision(room);
    await t7RefusedWith(room.roomId, { decision: 'decision.answered', requestId: 'evt_none', subjectDigest: first.subjectDigest, answer: 'x' }, 'request_not_open');
    await t7RefusedWith(room.roomId, { decision: 'decision.answered', requestId: first.requestId, subjectDigest: hex64(), answer: 'x' }, 'subject_digest_mismatch');
    await t7RefusedWith(room.roomId, { decision: 'command.approved', requestId: first.requestId, subjectDigest: first.subjectDigest }, 'decision_does_not_answer');
    const other = await boundRoom();
    const theirs = await requestDecision(other);
    await t7RefusedWith(room.roomId, { decision: 'decision.answered', requestId: theirs.requestId, subjectDigest: theirs.subjectDigest, answer: 'x' }, 'request_not_open');
    assert.equal(await roomState(other.roomId), 'BLOCKED_ON_FOUNDER', 'another room\'s request is untouched');

    await act(room.roomId, { decision: 'decision.answered', requestId: first.requestId, subjectDigest: first.subjectDigest, answer: 'Proceed.' });
    await t7RefusedWith(room.roomId, { decision: 'decision.answered', requestId: first.requestId, subjectDigest: first.subjectDigest, answer: 'again' }, 'not_blocked');
    const second = await requestDecision(room);
    await t7RefusedWith(room.roomId, { decision: 'decision.answered', requestId: first.requestId, subjectDigest: first.subjectDigest, answer: 'again' }, 'request_already_answered');
    await act(room.roomId, { decision: 'decision.answered', requestId: second.requestId, subjectDigest: second.subjectDigest, answer: 'Proceed.' });

    const c = recorded(await recordCeilingExceeded(t6Deps(), room.roomId, ceilingFigures(room, '5000')));
    await t7RefusedWith(room.roomId, { decision: 'ceiling.raised', requestId: c.requestId, subjectDigest: c.subjectDigest, newTokenCeiling: '5000' }, 'ceiling_not_raised');
    await t7RefusedWith(room.roomId, { decision: 'ceiling.raised', requestId: c.requestId, subjectDigest: c.subjectDigest, newTokenCeiling: '4999' }, 'ceiling_not_raised');
    await act(room.roomId, { decision: 'ceiling.raised', requestId: c.requestId, subjectDigest: c.subjectDigest, newTokenCeiling: '5001' });
    assert.equal((await decisionRows(room.commandId)).length, 3);
  });

  it('two concurrent acts on one request: one commits, the other is refused, one row', async () => {
    const room = await boundRoom();
    const r = await requestDecision(room);
    const attempt = (answer: string) =>
      decideT7(t7Deps(), room.roomId, { decision: 'decision.answered', requestId: r.requestId, subjectDigest: r.subjectDigest, answer, ...FOUNDER_SURFACE }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const results = await Promise.all([attempt('first'), attempt('second')]);
    assert.equal(results.filter((x) => x.ok).length, 1, 'one commits');
    const refused = results.find((x) => !x.ok);
    assert.ok(refused !== undefined && !refused.ok && refused.error instanceof T7ActRefusedError && refused.error.code === 'not_blocked');
    assert.equal((await decisionRows(room.commandId)).length, 1);
  });

  it('the same event id replays without a second row', async () => {
    const room = await boundRoom();
    const r = await requestDecision(room);
    const request = { decision: 'decision.answered' as const, requestId: r.requestId, subjectDigest: r.subjectDigest, answer: 'Proceed.', eventId: `evt_t7_${randomUUID()}` };
    await act(room.roomId, request);
    const again = await decideT7(t7Deps(), room.roomId, { ...request, ...FOUNDER_SURFACE });
    assert.ok(again.appended.result.ok && again.appended.result.outcome === 'replay');
    assert.equal(again.decided, null);
    assert.equal((await decisionRows(room.commandId)).length, 1);
  });
});

/* ---------------- the store's own check ---------------- */

describe('the journal store holds a T7 row to its T6 request at write time', { skip: SKIP_REASON }, () => {
  /** A T7 transition written past the governed path, its decision row built from `row`. */
  async function rogueAct(room: Room, requestId: string, row: Partial<DecisionRecordRowV2> & { commandId?: string }) {
    const eventId = `evt_rogue_${randomUUID()}`;
    return ledger!.appendDerived(room.roomId, {
      build: async () =>
        ({
          eventId,
          event: 'command.approved',
          actor: 'founder',
          attribution: { roleId: null, actorId: 'founder', ...FOUNDER_SURFACE },
          scope: { roomId: room.roomId, repo: REPO, paths: [] },
          evidence: [],
          occurredAt: NOW.toISOString(),
          facts: { boundRequestId: requestId },
        }) as LifecycleEvent,
      afterTransition: async (client, { entry }) =>
        journal!.inTransaction(client).appendDecision({
          commandId: room.commandId,
          decision: 'command.approved',
          recordedState: entry.fromState,
          planHash: room.planHash,
          authorizationRef: PLAN_DECISION_AUTHORIZATION_REF,
          lifecycleEventRef: { roomId: room.roomId, eventId: entry.eventId },
          requestRef: { roomId: room.roomId, eventId: requestId },
          subjectDigest: hex64(),
          ...row,
        }),
    });
  }

  it('refuses a row whose digest, Builder command or request is not the T6 entry\'s, and the transition rolls back with it', async () => {
    const room = await boundRoom();
    const q = recorded(await recordT6Request(t6Deps(), { roomId: room.roomId, event: 'command.queued', subject: commandSubject(room), proposer: proposerOf(room) }));
    const other = await boundRoom();
    const cases: Array<[string, Partial<DecisionRecordRowV2> & { commandId?: string }]> = [
      ['a digest the request did not record', {}],
      ['another Builder command', { subjectDigest: q.subjectDigest, commandId: other.commandId }],
      ['a request that is not a T6 entry', { subjectDigest: q.subjectDigest, requestRef: { roomId: room.roomId, eventId: (await ledger!.loadRoom(room.roomId)).state.entries[0]!.eventId } }],
    ];
    for (const [label, row] of cases) {
      const before = await footprint(room.roomId);
      await assert.rejects(rogueAct(room, q.requestId, row), (error: unknown) => error instanceof JournalLifecycleReferenceError || (error as Error).name === 'JournalSequenceError', label);
      assert.deepEqual(await footprint(room.roomId), before, `${label}: nothing commits`);
      assert.equal(await roomState(room.roomId), 'BLOCKED_ON_FOUNDER', label);
    }
    // The same act with the request's own digest and command commits.
    const ok = await rogueAct(room, q.requestId, { subjectDigest: q.subjectDigest });
    assert.ok(ok.result.ok && ok.result.outcome === 'transition');
    await assertVerified();
  });

  it('refuses a second act on an answered request even past the governed path (C7)', async () => {
    const room = await boundRoom();
    const q = recorded(await recordT6Request(t6Deps(), { roomId: room.roomId, event: 'command.queued', subject: commandSubject(room), proposer: proposerOf(room) }));
    await act(room.roomId, { decision: 'command.approved', requestId: q.requestId, subjectDigest: q.subjectDigest });
    // Open a new request, then try to answer the old one again with a forged ledger event.
    await recordT6Request(t6Deps(), { roomId: room.roomId, event: 'command.queued', subject: commandSubject(room, 'git tag v1'), proposer: proposerOf(room) });
    const before = await footprint(room.roomId);
    await assert.rejects(rogueAct(room, q.requestId, { subjectDigest: q.subjectDigest }), (error: unknown) => (error as Error).name === 'JournalSequenceError');
    assert.deepEqual(await footprint(room.roomId), before);
  });
});

/* ---------------- over HTTP ---------------- */

describe('T6 read and T7 act — over HTTP, through the fenced room append the server uses', { skip: SKIP_REASON }, () => {
  const ADJUDICATION = 't6-t7-storage-adjudication-token-xyz-abc';
  const CONTROL = 't6-t7-storage-control-plane-token-xyz-abc';

  // One server per process: a second could not take the leadership the first still holds.
  // The route's 503 with the adjudication token unset is pinned in t6-t7.test.ts.
  async function serve(body: (url: string) => Promise<void>): Promise<void> {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://user:secret@host.neon.tech/db?sslmode=require',
      CONTROL_PLANE_TOKEN: CONTROL,
      PHASE3_ADJUDICATION_TOKEN: ADJUDICATION,
      COMMIT_SHA: 'deadbeef',
    });
    const { rows } = await runtimePool!.query<{ now: Date }>('SELECT now() AS now');
    const clock = new ScriptedClock(rows[0]!.now.getTime(), 1_000_000);
    const gateway = createGatewaySurface({ pool: runtimePool!, config, clock, log: () => undefined });
    primeClockGate(gateway.clock, clock);
    const fenced = new PostgresLedgerStore(runtimePool!, gateway.roomAppendFence);
    const app = createServer({ config, pool: runtimePool!, store: fenced, startedAt: Date.now(), gateway, decisionJournal: journal! });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    try {
      await gateway.leadership.attemptAcquisition();
      assert.equal(gateway.leadership.canServe(), true, 'the node serves');
      await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await gateway.stop();
      await closeServer(server);
    }
  }

  const post = (url: string, roomId: string, token: string, body: Record<string, unknown>): Promise<Response> =>
    fetch(`${url}/control-plane/rooms/${roomId}/t7`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, attribution: FOUNDER_SURFACE }),
    });
  const read = (url: string, roomId: string, token: string): Promise<Response> =>
    fetch(`${url}/control-plane/rooms/${roomId}/t6-request`, { headers: { authorization: `Bearer ${token}` } });

  it('reads the open request behind the API token, and acts on it behind the adjudication token alone', async () => {
    await serve(async (url) => {
      const room = await boundRoom();
      const none = await read(url, room.roomId, CONTROL);
      assert.equal(none.status, 404);
      assert.deepEqual(await none.json(), { error: 'no_open_request', state: 'BUILDING' });
      const r = await requestDecision(room);
      const open = await read(url, room.roomId, CONTROL);
      const view = (await open.json()) as Record<string, unknown>;
      assert.equal(open.status, 200, JSON.stringify(view));
      assert.equal(view['requestId'], r.requestId);
      assert.equal(view['subjectDigest'], r.subjectDigest);
      assert.equal(view['event'], 'decision.requested');
      assert.equal(view['builderCommandId'], room.commandId);
      assert.equal((await read(url, room.roomId, 'not-the-token')).status, 401);

      const body = { decision: 'decision.answered', requestId: r.requestId, subjectDigest: r.subjectDigest, answer: 'Proceed.' };
      assert.equal((await post(url, room.roomId, CONTROL, body)).status, 401, 'no fallback to CONTROL_PLANE_TOKEN');
      const wrong = await post(url, room.roomId, ADJUDICATION, { ...body, subjectDigest: hex64() });
      assert.equal(wrong.status, 409);
      assert.equal(((await wrong.json()) as Record<string, unknown>)['error'], 'subject_digest_mismatch');
      const response = await post(url, room.roomId, ADJUDICATION, body);
      const answer = (await response.json()) as Record<string, unknown>;
      assert.equal(response.status, 201, JSON.stringify(answer));
      assert.equal(answer['requestId'], r.requestId);
      assert.equal(answer['builderCommandId'], room.commandId);
      assert.equal(await roomState(room.roomId), 'BUILDING');
      assert.equal((await read(url, room.roomId, CONTROL)).status, 404);
    });
  });
});

describe('the chain after everything above', { skip: SKIP_REASON }, () => {
  it('verify() holds from genesis', async () => {
    await assertVerified();
  });
});
