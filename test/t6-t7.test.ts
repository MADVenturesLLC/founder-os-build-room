/**
 * T6 requests and T7 acts without a database: the shared vocabulary
 * (`t6-t7-events.ts`), the T7 body's validation, the open-request rule, the
 * refusals `recordT6Request` makes before it takes the room lock, and the act
 * route with the adjudication token unset. The storage suite,
 * `t6-t7.storage.test.ts`, proves the paths against the real stores.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import { applyAll, initialLedger } from '../packages/ledger/src/index.js';
import { T7_DECISION_EVENTS, WITHHELD_TEXT, subjectDigest, withholdSubject, type TypedSubject } from '../packages/journal/src/index.js';
import {
  T6_EVENTS,
  T6_SUBJECT_TYPE,
  T7_ANSWERS,
  answers,
  isT6Event,
  readT6Payload,
} from '../packages/control-plane/src/t6-t7-events.js';
import { recordT6Request, type T6RequestDeps } from '../packages/control-plane/src/t6-request.js';
import { decideT7, openRequestEntry, t7ActRouter, validateT7ActBody, type T7ActDeps } from '../packages/control-plane/src/t7-act.js';
import { JournalCredentialMaterialError } from '../packages/control-plane/src/journal-store.js';
import { GOVERNED_PATH_EVENTS } from '../packages/control-plane/src/governed-events.js';
import type { EventName } from '../packages/contracts/src/index.js';
import { makeEvent } from './helpers.js';
import { closeServer } from './support/close-server.js';

const ROOM = '3c2b1a09-8f7e-4d6c-9b5a-0123456789ab';
const GATEWAY = '5e4d3c2b-1a09-4f8e-8d7c-abcdef012345';
const RUNTIME_ROOM = 'room-11111111-2222-4333-8444-555555555555';
const COMMAND = 'cmd_0123456789abcdef01234567';
const DIGEST = 'a'.repeat(64);
const SURFACE = { actualModel: 'n/a (human Founder decision)', executionSurface: 'claude-code' };

describe('t6-t7 · the shared vocabulary', () => {
  it('pairs each T6 event with its subject type and the T7 acts that answer it, and nothing else', () => {
    assert.deepEqual([...T6_EVENTS], ['decision.requested', 'command.queued', 'ceiling.exceeded']);
    assert.deepEqual(T6_SUBJECT_TYPE, { 'decision.requested': 'decision', 'command.queued': 'command', 'ceiling.exceeded': 'ceiling' });
    assert.deepEqual(
      Object.values(T7_ANSWERS).flat().sort(),
      [...T7_DECISION_EVENTS].sort(),
      'every T7 act answers exactly one T6 event',
    );
    assert.ok(answers('command.denied', 'command.queued'));
    assert.ok(!answers('command.approved', 'decision.requested'));
    assert.ok(!answers('ceiling.raised', 'command.queued'));
    assert.ok(isT6Event('ceiling.exceeded'));
    assert.ok(!isT6Event('ceiling.raised'));
  });

  it('keeps every T6 and T7 event off the generic route', () => {
    for (const event of [...T6_EVENTS, ...T7_DECISION_EVENTS]) assert.ok(GOVERNED_PATH_EVENTS.has(event as EventName), event);
  });

  it('reads a stored t6 member back only when it is whole and agrees with itself', () => {
    const subject: TypedSubject = { subjectType: 'command', roomId: ROOM, commandId: COMMAND, actionKind: 'shell', category: 'git', commandText: 'git push' };
    const good = { subject, subjectDigest: DIGEST, builderCommandId: COMMAND };
    assert.deepEqual(readT6Payload(good), good);
    assert.equal(readT6Payload(null), null);
    assert.equal(readT6Payload([good]), null);
    assert.equal(readT6Payload({ ...good, subjectDigest: 'A'.repeat(64) }), null, 'digest not lowercase hex');
    assert.equal(readT6Payload({ ...good, builderCommandId: 'cmd_other' }), null, 'the command named twice must agree');
    assert.equal(readT6Payload({ ...good, subject: { ...subject, subjectType: 'other' } }), null);
    assert.equal(readT6Payload({ subjectDigest: DIGEST, builderCommandId: COMMAND }), null);
  });
});

describe('t6-t7 · the T7 body', () => {
  const base = { requestId: 'evt_req', subjectDigest: DIGEST, attribution: SURFACE };
  const ok = (body: Record<string, unknown>) => {
    const v = validateT7ActBody(body);
    assert.ok(v.ok, JSON.stringify(v));
    return v.ok ? v.value : null;
  };
  const bad = (body: unknown, pattern: RegExp) => {
    const v = validateT7ActBody(body);
    assert.ok(!v.ok, JSON.stringify(body));
    if (!v.ok) assert.match(v.message, pattern);
  };

  it('accepts each act in its own shape', () => {
    assert.equal(ok({ ...base, decision: 'decision.answered', answer: 'Proceed.' })?.answer, 'Proceed.');
    assert.equal(ok({ ...base, decision: 'command.approved' })?.answer, undefined);
    assert.equal(ok({ ...base, decision: 'command.denied', eventId: 'evt_mine' })?.eventId, 'evt_mine');
    assert.equal(ok({ ...base, decision: 'ceiling.raised', newTokenCeiling: '200000' })?.newTokenCeiling, '200000');
  });

  it('refuses everything else, naming the field and never echoing a value', () => {
    bad(null, /object/);
    bad({ ...base, decision: 'plan.approved' }, /decision must be one of/);
    bad({ ...base, decision: 'command.approved', extra: 1 }, /outside the T7 act shape/);
    bad({ ...base, decision: 'command.approved', requestId: '' }, /requestId/);
    bad({ ...base, decision: 'command.approved', subjectDigest: 'xyz' }, /subjectDigest/);
    bad({ ...base, decision: 'decision.answered' }, /answer is required/);
    bad({ ...base, decision: 'decision.answered', answer: '   ' }, /answer is required/);
    bad({ ...base, decision: 'decision.answered', answer: 'x'.repeat(20_001) }, /longer than/);
    bad({ ...base, decision: 'command.approved', answer: 'x' }, /decision.answered alone/);
    bad({ ...base, decision: 'ceiling.raised' }, /newTokenCeiling is required/);
    bad({ ...base, decision: 'ceiling.raised', newTokenCeiling: '0' }, /newTokenCeiling is required/);
    bad({ ...base, decision: 'ceiling.raised', newTokenCeiling: '0100' }, /newTokenCeiling is required/);
    bad({ ...base, decision: 'command.denied', newTokenCeiling: '5' }, /ceiling.raised alone/);
    bad({ ...base, decision: 'command.denied', attribution: undefined }, /attribution is required/);
    bad({ ...base, decision: 'command.denied', attribution: { ...SURFACE, roleId: 'founder' } }, /outside \{ actualModel, executionSurface \}/);
    const secret = 'ghp_' + 'z'.repeat(36);
    const v = validateT7ActBody({ ...base, decision: 'command.approved', subjectDigest: secret });
    assert.ok(!v.ok && !v.message.includes(secret));
  });
});

describe('t6-t7 · the open request', () => {
  const TO_BUILDING: EventName[] = ['scope.captured', 'task.dispatched.planner', 'plan.submitted', 'plan.approved'];
  const state = (names: EventName[]) => {
    const { state: reached, results } = applyAll(initialLedger(), names.map((name) => makeEvent(name)));
    assert.ok(results.every((r) => r.ok && r.kind === 'transition'), 'every event transitions');
    return reached;
  };

  it('is the latest T6 entry with no T7 after it', () => {
    assert.equal(openRequestEntry(state(TO_BUILDING)), null);
    const blocked = state([...TO_BUILDING, 'decision.requested']);
    assert.equal(openRequestEntry(blocked)?.event, 'decision.requested');
    assert.equal(openRequestEntry(state([...TO_BUILDING, 'decision.requested', 'decision.answered'])), null);
    const again = state([...TO_BUILDING, 'command.queued', 'command.denied', 'ceiling.exceeded']);
    assert.equal(openRequestEntry(again)?.event, 'ceiling.exceeded');
  });
});

describe('t6-t7 · recordT6Request refuses before the room lock', () => {
  const untouched: T6RequestDeps = {
    ledger: {
      appendDerived: async () => {
        throw new Error('the ledger must not be reached');
      },
    },
    journal: {
      inTransaction: () => {
        throw new Error('the journal must not be reached');
      },
    },
    dispatcher: { roleId: 'builder', actorId: 'control-plane:test', actualModel: 'n/a', executionSurface: 'claude-code' },
    mintEventId: () => 'evt_unit',
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  };
  const decision: TypedSubject = {
    subjectType: 'decision',
    roomId: ROOM,
    commandId: COMMAND,
    reason: 'MATERIAL_PLAN_DRIFT',
    summary: 'a write outside scope',
    paths: ['docs/x.md'],
  };
  const proposer = { gatewayId: GATEWAY, runtimeRoomId: RUNTIME_ROOM };
  const refused = async (request: Parameters<typeof recordT6Request>[1], code: string) => {
    const outcome = await recordT6Request(untouched, request);
    assert.equal(outcome.kind, 'refused', JSON.stringify(outcome));
    if (outcome.kind === 'refused') assert.equal(outcome.code, code, outcome.reason);
  };

  it('refuses malformed ids, a missing or unexpected proposer, a subject of the wrong type or room, and an unencodable subject', async () => {
    await refused({ roomId: 'not-a-uuid', event: 'decision.requested', subject: decision, proposer }, 'invalid_request');
    await refused({ roomId: ROOM, event: 'decision.requested', subject: decision }, 'invalid_request');
    await refused({ roomId: ROOM, event: 'decision.requested', subject: decision, proposer: { ...proposer, gatewayId: 'x' } }, 'invalid_request');
    await refused({ roomId: ROOM, event: 'decision.requested', subject: decision, proposer: { ...proposer, runtimeRoomId: GATEWAY } }, 'invalid_request');
    await refused(
      {
        roomId: ROOM,
        event: 'ceiling.exceeded',
        subject: { subjectType: 'ceiling', roomId: ROOM, commandId: COMMAND, tokenCeiling: '1', tokensSpent: '0', tokensReserved: '0', tokensRequested: '2' },
        proposer,
      },
      'invalid_request',
    );
    await refused({ roomId: ROOM, event: 'command.queued', subject: decision, proposer }, 'subject_type_mismatch');
    await refused({ roomId: ROOM, event: 'decision.requested', subject: { ...decision, roomId: GATEWAY }, proposer }, 'subject_room_mismatch');
    await refused({ roomId: ROOM, event: 'decision.requested', subject: { ...decision, summary: '' }, proposer }, 'invalid_subject');
    await refused({ roomId: ROOM, event: 'decision.requested', subject: { ...decision, reason: 'OTHER' as 'MATERIAL_PLAN_DRIFT' }, proposer }, 'invalid_subject');
  });

  it('forms the digest from the subject as carried: a field that may hold a secret is withheld whole, any other is as given', () => {
    const withSecret: TypedSubject = { ...decision, summary: 'ran it with --password hunter2hunter2', paths: ['docs/notes.md', 'token=abcd1234abcd1234'] };
    const carried = withholdSubject(withSecret);
    assert.ok(carried.subjectType === 'decision');
    assert.equal(carried.summary, WITHHELD_TEXT, 'withheld whole, never in part');
    assert.deepEqual(carried.paths, ['docs/notes.md', WITHHELD_TEXT], 'each path on its own');
    assert.ok(!JSON.stringify(carried).includes('hunter2') && !JSON.stringify(carried).includes('abcd1234'));
    assert.deepEqual(withholdSubject(decision), decision, 'a subject with nothing to withhold is carried exactly as given');
    assert.equal(subjectDigest(carried), subjectDigest(withholdSubject(carried)), 'withholding is idempotent, so the digest is stable');
  });
});

describe('t7-act · an answer that may carry a secret', () => {
  it('is refused before anything is read or written, never altered', async () => {
    const untouched = (): never => {
      throw new Error('nothing is read or written for a refused answer');
    };
    const deps = { ledger: { appendDerived: untouched }, journal: { inTransaction: untouched } } as unknown as T7ActDeps;
    for (const answer of ['Proceed. token=abcd1234abcd1234', 'use --password hunter2hunter2', 'Bearer abcdefghijklmnopqrstuvwxyz012345']) {
      await assert.rejects(
        decideT7(deps, ROOM, { decision: 'decision.answered', requestId: 'evt_r', subjectDigest: DIGEST, answer, ...SURFACE }),
        (error: unknown) => error instanceof JournalCredentialMaterialError,
        answer,
      );
    }
  });
});

describe('t6-t7 · the act route with the adjudication token unset', () => {
  it('answers 503 t7_act_disabled before it reads the body, and reaches nothing', async () => {
    const never: RequestHandler = () => {
      throw new Error('nothing after the refusal runs');
    };
    const app = express();
    app.use(
      t7ActRouter({
        ledger: {
          appendDerived: async () => {
            throw new Error('the ledger must not be reached');
          },
        },
        journal: {
          inTransaction: () => {
            throw new Error('the journal must not be reached');
          },
        },
        requireAdjudicationToken: null,
        requireLeader: never,
        requireToken: never,
        reader: {
          loadRoom: async () => {
            throw new Error('not read');
          },
          payloads: {
            query: async () => {
              throw new Error('not read');
            },
          },
        },
      }),
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const response = await fetch(`${url}/control-plane/rooms/${ROOM}/t7`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{ not json',
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 't7_act_disabled' });
    } finally {
      await closeServer(server);
    }
  });
});
