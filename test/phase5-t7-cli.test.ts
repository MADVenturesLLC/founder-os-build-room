/**
 * The Founder's T7 call (`packages/run-harness/src/phase5/t7-cli.ts`)
 * against a recording fetch: what each command sends, with which token; that
 * the request id and digest are the Founder's own, never filled in; the
 * usage refusals, which send nothing; and that no token is ever printed.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FOUNDER_ATTRIBUTION, phase5T7Main, type T7CliIo } from '../packages/run-harness/src/phase5/t7-cli.js';

const ROOM = '3c2b1a09-8f7e-4d6c-9b5a-0123456789ab';
const DIGEST = 'c'.repeat(64);
const API = 'api-token-for-the-t7-cli-suite-0123456789';
const ADJ = 'adjudication-token-for-the-t7-cli-suite-0123';
const ORIGIN = 'https://control.example.test';

interface Sent {
  readonly url: string;
  readonly method: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

function harness(env: Record<string, string | undefined>, status = 201, answer: unknown = { ok: true }) {
  const sent: Sent[] = [];
  const printed: string[] = [];
  const io: T7CliIo = {
    env,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      sent.push({
        url,
        method: init?.method,
        authorization: headers.get('authorization') ?? undefined,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(answer), { status });
    },
    out: (text) => printed.push(text),
    readText: async (path) => (path === '/answers/one.txt' ? `answer from ${path}\n` : ''),
  };
  return { io, sent, printed };
}

const ENV = { CONTROL_PLANE_URL: ORIGIN, CONTROL_PLANE_TOKEN: API, PHASE3_ADJUDICATION_TOKEN: ADJ };

describe('phase5:t7 · show', () => {
  it('reads the open request with the API token alone', async () => {
    const { io, sent } = harness(ENV, 200);
    assert.equal(await phase5T7Main(['show', ROOM], io), 0);
    assert.deepEqual(sent, [{ url: `${ORIGIN}/control-plane/rooms/${ROOM}/t6-request`, method: 'GET', authorization: `Bearer ${API}`, body: undefined }]);
  });

  it('needs only the API token, and exits 1 on a 404', async () => {
    const { io } = harness({ CONTROL_PLANE_URL: ORIGIN, CONTROL_PLANE_TOKEN: API }, 404, { error: 'no_open_request' });
    assert.equal(await phase5T7Main(['show', ROOM], io), 1);
  });
});

describe('phase5:t7 · act', () => {
  it('posts each act with the adjudication token, naming the request and digest it was given', async () => {
    const cases: Array<[string[], Record<string, unknown>]> = [
      [['command.approved', '--request', 'evt_r1', '--digest', DIGEST], {}],
      [['command.denied', '--digest', DIGEST, '--request', 'evt_r2'], {}],
      [['decision.answered', '--request', 'evt_r3', '--digest', DIGEST, '--answer', 'Proceed.'], { answer: 'Proceed.' }],
      [['decision.answered', '--request', 'evt_r4', '--digest', DIGEST, '--answer-file', '/answers/one.txt'], { answer: 'answer from /answers/one.txt\n' }],
      [['ceiling.raised', '--request', 'evt_r5', '--digest', DIGEST, '--new-ceiling', '250000'], { newTokenCeiling: '250000' }],
    ];
    for (const [args, extra] of cases) {
      const { io, sent } = harness(ENV);
      assert.equal(await phase5T7Main(['act', ROOM, ...args], io), 0, args.join(' '));
      assert.equal(sent.length, 1);
      const call = sent[0]!;
      assert.equal(call.url, `${ORIGIN}/control-plane/rooms/${ROOM}/t7`);
      assert.equal(call.method, 'POST');
      assert.equal(call.authorization, `Bearer ${ADJ}`);
      const requestId = args[args.indexOf('--request') + 1];
      assert.deepEqual(call.body, { decision: args[0], requestId, subjectDigest: DIGEST, ...extra, attribution: { ...FOUNDER_ATTRIBUTION } });
    }
  });

  it('exits 1 and prints the refusal when the control plane refuses', async () => {
    const { io, printed } = harness(ENV, 409, { error: 'subject_digest_mismatch' });
    assert.equal(await phase5T7Main(['act', ROOM, 'command.approved', '--request', 'evt_r', '--digest', DIGEST], io), 1);
    assert.ok(printed.some((line) => line.includes('subject_digest_mismatch')));
  });

  it('never retries a write whose answer was lost, and says how to find out', async () => {
    let calls = 0;
    const printed: string[] = [];
    const io: T7CliIo = {
      env: ENV,
      fetch: async () => {
        calls += 1;
        throw new Error('socket hang up');
      },
      out: (text) => printed.push(text),
    };
    assert.equal(await phase5T7Main(['act', ROOM, 'command.denied', '--request', 'evt_r', '--digest', DIGEST], io), 1);
    assert.equal(calls, 1);
    assert.ok(printed.some((line) => line.includes('run show before acting again')));
  });
});

describe('phase5:t7 · refusals send nothing', () => {
  const refused = async (argv: string[], env: Record<string, string | undefined> = ENV) => {
    const { io, sent, printed } = harness(env);
    assert.equal(await phase5T7Main(argv, io), 2, argv.join(' '));
    assert.equal(sent.length, 0, argv.join(' '));
    return printed.join('\n');
  };

  it('refuses usage outside the two commands', async () => {
    await refused([]);
    await refused(['decide', ROOM]);
    await refused(['show']);
    await refused(['show', 'ROOM']);
    await refused(['show', ROOM, 'extra']);
    await refused(['act', ROOM, 'plan.approved', '--request', 'r', '--digest', DIGEST]);
    await refused(['act', ROOM, 'command.approved', '--digest', DIGEST]);
    await refused(['act', ROOM, 'command.approved', '--request', 'r']);
    await refused(['act', ROOM, 'command.approved', '--request', 'r', '--digest', 'C'.repeat(64)]);
    await refused(['act', ROOM, 'command.approved', '--request', 'r', '--digest', DIGEST, '--answer', 'x']);
    await refused(['act', ROOM, 'decision.answered', '--request', 'r', '--digest', DIGEST]);
    await refused(['act', ROOM, 'decision.answered', '--request', 'r', '--digest', DIGEST, '--answer', 'x', '--answer-file', '/a']);
    await refused(['act', ROOM, 'decision.answered', '--request', 'r', '--digest', DIGEST, '--answer', '  ']);
    await refused(['act', ROOM, 'ceiling.raised', '--request', 'r', '--digest', DIGEST]);
    await refused(['act', ROOM, 'ceiling.raised', '--request', 'r', '--digest', DIGEST, '--new-ceiling', '007']);
    await refused(['act', ROOM, 'command.denied', '--request', 'r', '--digest', DIGEST, '--new-ceiling', '5']);
    await refused(['act', ROOM, 'command.denied', '--request', 'r', '--request', 's', '--digest', DIGEST]);
    await refused(['act', ROOM, 'command.denied', '--request', 'r', '--digest', DIGEST, '--force', 'yes']);
  });

  it('refuses a missing token or an origin that is not one, and never prints a token', async () => {
    await refused(['show', ROOM], { CONTROL_PLANE_URL: ORIGIN });
    await refused(['act', ROOM, 'command.denied', '--request', 'r', '--digest', DIGEST], { CONTROL_PLANE_URL: ORIGIN, CONTROL_PLANE_TOKEN: API });
    await refused(['show', ROOM], { ...ENV, CONTROL_PLANE_URL: `${ORIGIN}/path` });
    await refused(['show', ROOM], { ...ENV, CONTROL_PLANE_URL: 'http://control.example.test' });
    await refused(['show', ROOM], { ...ENV, CONTROL_PLANE_URL: '' });
    const printed = await refused(['show', API], ENV);
    assert.ok(!printed.includes(API) && !printed.includes(ADJ), 'tokens are withheld from every line');
  });

  it('allows plain http to a loopback control plane only', async () => {
    const { io, sent } = harness({ ...ENV, CONTROL_PLANE_URL: 'http://127.0.0.1:8080' }, 200);
    assert.equal(await phase5T7Main(['show', ROOM], io), 0);
    assert.equal(sent[0]!.url, `http://127.0.0.1:8080/control-plane/rooms/${ROOM}/t6-request`);
  });
});
