#!/usr/bin/env node
/**
 * `npm run phase5:t7` — the Founder's call to the T7 endpoint
 * (FOUNDER-ACT-20261201-BR-PHASE5-STEP3, B3: "the run harness's call to that
 * endpoint for my use"). The Founder runs it, on their own machine.
 *
 * Two commands:
 *
 *   show <roomId>
 *     reads the room's open T6 request (`GET /control-plane/rooms/:id/t6-request`,
 *     API token): its request id, event, the subject as carried and its digest.
 *
 *   act <roomId> <decision> --request <requestId> --digest <subjectDigest>
 *       [--answer <text> | --answer-file <path>] [--new-ceiling <tokens>]
 *     posts the act (`POST /control-plane/rooms/:id/t7`, adjudication token).
 *     The request id and the digest are the Founder's to name, as `show`
 *     printed them: the harness never fills them in, so the act decides the
 *     request the Founder read and is refused if the room's open request is
 *     any other (journal ruling C6, C7). `--answer` or `--answer-file` goes
 *     with `decision.answered` alone, `--new-ceiling` with `ceiling.raised`
 *     alone. A write is never retried: an act whose answer was lost may have
 *     taken effect, and `show` tells which.
 *
 * Configuration, from the environment:
 *   CONTROL_PLANE_URL          the control plane's origin (scheme, host, port; no path)
 *   CONTROL_PLANE_TOKEN        the API token, for `show`
 *   PHASE3_ADJUDICATION_TOKEN  the Founder's control-plane credential, for `act` (journal ruling E1)
 * Each command reads only the token it uses. No token is ever printed, logged
 * or written; any text the harness prints has both withheld.
 *
 * Exit codes: 0 the control plane answered 2xx; 1 it answered otherwise (the
 * answer is printed); 2 nothing was sent: usage or configuration.
 */

import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const T7_DECISIONS = ['decision.answered', 'command.approved', 'command.denied', 'ceiling.raised'] as const;
export const REQUEST_TIMEOUT_MS = 30_000;
/** The relaying surface the act's attribution names: this harness, on the Founder's behalf. */
export const FOUNDER_ATTRIBUTION = { actualModel: 'n/a (human Founder decision)', executionSurface: 'build-room-run-harness' } as const;

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface T7CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: Fetch;
  readonly out: (text: string) => void;
  readonly readText?: (path: string) => Promise<string>;
}

class UsageError extends Error {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const CEILING_RE = /^[1-9][0-9]*$/;

const USAGE = [
  'usage: phase5:t7 show <roomId>',
  '       phase5:t7 act <roomId> <decision> --request <requestId> --digest <subjectDigest>',
  '                 [--answer <text> | --answer-file <path>] [--new-ceiling <tokens>]',
  `decision: ${T7_DECISIONS.join(' | ')}`,
].join('\n');

function origin(env: T7CliIo['env']): string {
  const raw = (env['CONTROL_PLANE_URL'] ?? '').trim();
  if (raw === '') throw new UsageError('CONTROL_PLANE_URL is not set');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UsageError('CONTROL_PLANE_URL is not a URL');
  }
  if (raw !== parsed.origin) throw new UsageError('CONTROL_PLANE_URL must be an origin alone: scheme, host and port, no path');
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new UsageError('CONTROL_PLANE_URL must be https (http only to a loopback address)');
  }
  return parsed.origin;
}

function token(env: T7CliIo['env'], name: 'CONTROL_PLANE_TOKEN' | 'PHASE3_ADJUDICATION_TOKEN'): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') throw new UsageError(`${name} is not set`);
  return value;
}

/** Withhold both tokens from any text the harness prints. */
export function withhold(text: string, env: T7CliIo['env']): string {
  return [env['CONTROL_PLANE_TOKEN'], env['PHASE3_ADJUDICATION_TOKEN']]
    .filter((secret): secret is string => secret !== undefined && secret !== '')
    .reduce((t, secret) => t.split(secret).join('[withheld]'), text);
}

interface ActArgs {
  readonly roomId: string;
  readonly decision: (typeof T7_DECISIONS)[number];
  readonly requestId: string;
  readonly subjectDigest: string;
  readonly answer?: { readonly text: string } | { readonly file: string };
  readonly newTokenCeiling?: string;
}

function parseAct(args: readonly string[]): ActArgs {
  const [roomId, decision, ...rest] = args;
  if (roomId === undefined || !UUID_RE.test(roomId)) throw new UsageError('roomId must be a lowercase UUID');
  if (!(T7_DECISIONS as readonly string[]).includes(decision ?? '')) throw new UsageError(`decision must be one of ${T7_DECISIONS.join(', ')}`);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i] as string;
    const value = rest[i + 1];
    if (!['--request', '--digest', '--answer', '--answer-file', '--new-ceiling'].includes(flag)) throw new UsageError(`unknown flag ${flag}`);
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    if (flags.has(flag)) throw new UsageError(`${flag} given twice`);
    flags.set(flag, value);
  }
  const requestId = flags.get('--request');
  const subjectDigest = flags.get('--digest');
  if (requestId === undefined || requestId.trim() === '') throw new UsageError('--request is required: the request id show printed');
  if (subjectDigest === undefined || !HEX64_RE.test(subjectDigest)) {
    throw new UsageError('--digest is required: the subject digest show printed, 64 lowercase hex');
  }
  const answer = flags.get('--answer');
  const answerFile = flags.get('--answer-file');
  const ceiling = flags.get('--new-ceiling');
  if (decision === 'decision.answered') {
    if ((answer === undefined) === (answerFile === undefined)) throw new UsageError('decision.answered takes exactly one of --answer and --answer-file');
  } else if (answer !== undefined || answerFile !== undefined) {
    throw new UsageError('--answer and --answer-file go with decision.answered alone');
  }
  if (decision === 'ceiling.raised') {
    if (ceiling === undefined || !CEILING_RE.test(ceiling)) throw new UsageError('ceiling.raised needs --new-ceiling, a whole number of tokens of at least 1');
  } else if (ceiling !== undefined) {
    throw new UsageError('--new-ceiling goes with ceiling.raised alone');
  }
  return {
    roomId,
    decision: decision as ActArgs['decision'],
    requestId,
    subjectDigest,
    ...(answer !== undefined ? { answer: { text: answer } } : answerFile !== undefined ? { answer: { file: answerFile } } : {}),
    ...(ceiling === undefined ? {} : { newTokenCeiling: ceiling }),
  };
}

async function send(io: T7CliIo, url: string, init: RequestInit): Promise<number> {
  let response: Response;
  try {
    response = await io.fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    io.out(withhold(`no answer from the control plane: ${error instanceof Error ? error.message : String(error)}`, io.env));
    io.out(init.method === 'POST' ? 'The act may or may not have taken effect: run show before acting again.' : '');
    return 1;
  }
  const text = await response.text();
  io.out(withhold(`HTTP ${response.status}`, io.env));
  io.out(withhold(text, io.env));
  return response.ok ? 0 : 1;
}

/** Run one command. Returns the exit code; prints through `io.out` alone. */
export async function phase5T7Main(argv: readonly string[], io: T7CliIo): Promise<number> {
  try {
    const [command, ...args] = argv;
    if (command === 'show') {
      const roomId = args[0];
      if (roomId === undefined || !UUID_RE.test(roomId) || args.length !== 1) throw new UsageError('show takes one lowercase UUID room id');
      const base = origin(io.env);
      const apiToken = token(io.env, 'CONTROL_PLANE_TOKEN');
      return await send(io, `${base}/control-plane/rooms/${roomId}/t6-request`, {
        method: 'GET',
        headers: { authorization: `Bearer ${apiToken}` },
      });
    }
    if (command === 'act') {
      const act = parseAct(args);
      const base = origin(io.env);
      const adjudication = token(io.env, 'PHASE3_ADJUDICATION_TOKEN');
      let answer: string | undefined;
      if (act.answer !== undefined) {
        answer = 'text' in act.answer ? act.answer.text : await (io.readText ?? ((path: string) => readFile(path, 'utf8')))(act.answer.file);
        if (answer.trim() === '') throw new UsageError('the answer is empty');
      }
      const body = {
        decision: act.decision,
        requestId: act.requestId,
        subjectDigest: act.subjectDigest,
        ...(answer === undefined ? {} : { answer }),
        ...(act.newTokenCeiling === undefined ? {} : { newTokenCeiling: act.newTokenCeiling }),
        attribution: { ...FOUNDER_ATTRIBUTION },
      };
      return await send(io, `${base}/control-plane/rooms/${act.roomId}/t7`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adjudication}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    throw new UsageError(command === undefined ? 'no command' : `unknown command ${command}`);
  } catch (error) {
    if (error instanceof UsageError) {
      io.out(withhold(`phase5:t7: ${error.message}`, io.env));
      io.out(USAGE);
      return 2;
    }
    io.out(withhold(`phase5:t7: ${error instanceof Error ? error.message : String(error)}`, io.env));
    return 2;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  phase5T7Main(process.argv.slice(2), {
    env: process.env,
    fetch: (input, init) => fetch(input, init),
    out: (text) => {
      if (text !== '') process.stdout.write(`${text}\n`);
    },
  }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 2;
    },
  );
}
