/**
 * Phase 5 build step 3, the journal: spec (d) v2 (`BRJ:d:2`) for the
 * Founder's T7 acts, spec (f) (`BRJ:f:1`) for the typed subject of a T6
 * request and the Founder's answer, and the verifier rules that read them
 * (contract §2, §6.2, §8.3; FOUNDER-RULING-20261117-BR-JOURNAL-PHASE5 C2,
 * C5, C7, C9, G2, G3; FOUNDER-RULING-20261117-BR-T7-COMMAND-ID B1, B2).
 *
 * The committed vector files are held byte-identical to a fresh build by
 * `journal-vectors.test.ts`; these tests hold the rules the bytes encode.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GENESIS_CHAIN_HASH,
  SPEC_ID_D,
  SPEC_ID_D2,
  answerDigest,
  boundDecisionDefect,
  chainHash,
  commandSpecOrderDefect,
  containsCredentialMaterial,
  decisionSpecOrderDefect,
  decodeDecisionRecordRow,
  decodeDecisionRecordRowV2,
  decodeJournalRow,
  encodeDecisionAnswer,
  encodeDecisionRecordRow,
  encodeDecisionRecordRowV2,
  encodeTypedSubject,
  journalRowSpec,
  redactArgv,
  redactCommandLine,
  WITHHELD_TEXT,
  textNeedsWithholding,
  withholdSubject,
  withholdText,
  redactText,
  subjectDigest,
  t7ChainDefect,
  textContainsCredentialMaterial,
  type BoundEntry,
  type ChainEntry,
  type DecisionRecordRow,
  type DecisionRecordRowV2,
  type TypedSubject,
} from '../packages/journal/src/index.js';
import {
  ANSWER_VECTOR_INPUT,
  DECISION_V2_VECTOR_ROWS,
  SUBJECT_VECTOR_INPUTS,
} from './support/journal-vector-source.js';

const vectorsDir = fileURLToPath(new URL('../../packages/journal/vectors/', import.meta.url));
const PAT = `ghp_${'Z'.repeat(36)}`;

const v2 = (index: number): DecisionRecordRowV2 => (DECISION_V2_VECTOR_ROWS[index] as { row: DecisionRecordRowV2 }).row;
const subject = (index: number): TypedSubject => (SUBJECT_VECTOR_INPUTS[index] as { subject: TypedSubject }).subject;
const hex = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'hex'));

interface ChainFileRow {
  readonly spec: string;
  readonly command_id: string;
  readonly canonical_hex: string;
  readonly chain_hash: string;
}

function loadChain(): ChainEntry[] {
  const parsed = JSON.parse(readFileSync(`${vectorsDir}chain-t7.json`, 'utf8')) as { rows: ChainFileRow[] };
  let prior = GENESIS_CHAIN_HASH;
  return parsed.rows.map((row) => {
    const bytes = hex(row.canonical_hex);
    assert.equal(chainHash(prior, bytes), row.chain_hash);
    prior = row.chain_hash;
    const decoded = decodeJournalRow(bytes);
    return { seq: decoded.row.seq, commandId: row.command_id, decoded };
  });
}

function specsOf(): string[] {
  const parsed = JSON.parse(readFileSync(`${vectorsDir}chain-t7.json`, 'utf8')) as { rows: ChainFileRow[] };
  return parsed.rows.map((row) => journalRowSpec(hex(row.canonical_hex)));
}

describe('journal-t7 · spec (d) v2 encodes the T7 acts by its event matrix', () => {
  it('encodes every vector row and decodes it back to its input', () => {
    for (const { name, row } of DECISION_V2_VECTOR_ROWS) {
      const bytes = encodeDecisionRecordRowV2(row);
      assert.deepEqual(decodeDecisionRecordRowV2(bytes), row, name);
      const dispatched = decodeJournalRow(bytes);
      assert.equal(dispatched.recordClass, 'decision', name);
      assert.deepEqual(dispatched.row, row, name);
    }
  });

  it('carries the v1 events under v2 with no T7 field, and their bytes differ from v1 only by version and the four absent fields', () => {
    const approved = v2(0);
    const v1Bytes = Buffer.from(encodeDecisionRecordRow(approved as DecisionRecordRow));
    const v2Bytes = Buffer.from(encodeDecisionRecordRowV2(approved));
    assert.notDeepEqual(v1Bytes, v2Bytes);
    const tail = Buffer.from([0x0b, 0x00, 0x0c, 0x00, 0x0d, 0x00, 0x0e, 0x00]);
    assert.deepEqual(v2Bytes.subarray(v2Bytes.length - tail.length), tail);
    const decodedV1 = decodeJournalRow(v1Bytes);
    assert.ok(decodedV1.recordClass === 'decision' && decodedV1.row.decision === 'plan.approved');
  });

  it('refuses a T7 act under v1, and a T7 field on a v1 row', () => {
    assert.throws(() => encodeDecisionRecordRow(v2(3) as unknown as DecisionRecordRow), /T7 act, which only BRJ:d:2 encodes/);
    assert.throws(
      () => encodeDecisionRecordRow({ ...(v2(0) as DecisionRecordRow), subjectDigest: 'a'.repeat(64) } as unknown as DecisionRecordRow),
      /only BRJ:d:2 carries the T7 elements/,
    );
  });

  it('refuses a T7 field on a plan decision under v2', () => {
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(0), requestRef: { roomId: 'r', eventId: 'e' } }), /carries no requestRef/);
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(1), newTokenCeiling: '5' }), /carries no newTokenCeiling/);
  });

  it('requires request_ref and subject_digest on every T7 act, from BLOCKED_ON_FOUNDER, with a plan_hash', () => {
    for (const index of [2, 3, 4, 5]) {
      const row = v2(index);
      assert.throws(() => encodeDecisionRecordRowV2({ ...row, requestRef: undefined }), /request_ref/);
      assert.throws(() => encodeDecisionRecordRowV2({ ...row, subjectDigest: undefined }), /subject_digest is required/);
      assert.throws(() => encodeDecisionRecordRowV2({ ...row, subjectDigest: 'ABC' }), /64 lowercase hex/);
      assert.throws(() => encodeDecisionRecordRowV2({ ...row, recordedState: 'BUILDING' }), /fires only from BLOCKED_ON_FOUNDER/);
      assert.throws(() => encodeDecisionRecordRowV2({ ...row, planHash: undefined }), /plan_hash is required/);
    }
  });

  it('holds a T7 act to its own room, and never to its own lifecycle entry as the request', () => {
    const row = v2(3);
    assert.throws(
      () => encodeDecisionRecordRowV2({ ...row, requestRef: { roomId: 'another-room', eventId: row.requestRef?.eventId ?? '' } }),
      /request of its own room/,
    );
    assert.throws(
      () => encodeDecisionRecordRowV2({ ...row, requestRef: { roomId: row.lifecycleEventRef.roomId, eventId: row.lifecycleEventRef.eventId } }),
      /never the T7 act's own lifecycle entry/,
    );
  });

  it('carries answer_digest on decision.answered only, and new_token_ceiling on ceiling.raised only', () => {
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(2), answerDigest: undefined }), /answer_digest is required/);
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(3), answerDigest: 'a'.repeat(64) }), /carries no answer_digest/);
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(5), newTokenCeiling: undefined }), /new_token_ceiling is required/);
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(5), newTokenCeiling: '0400000' }), /not canonical/);
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(5), newTokenCeiling: '0' }), /not canonical/);
    assert.throws(() => encodeDecisionRecordRowV2({ ...v2(4), newTokenCeiling: '400000' }), /carries no new_token_ceiling/);
  });

  it('decodes each version only under its own spec id', () => {
    const v2Bytes = encodeDecisionRecordRowV2(v2(3));
    assert.throws(() => decodeDecisionRecordRow(v2Bytes), /expected spec BRJ:d:1/);
    const v1Bytes = encodeDecisionRecordRow(v2(0) as DecisionRecordRow);
    assert.throws(() => decodeDecisionRecordRowV2(v1Bytes), /expected spec BRJ:d:2/);
  });

  it('refuses v2 bytes that carry a T7 field on a plan decision, by the round trip', () => {
    const good = Buffer.from(encodeDecisionRecordRowV2(v2(0)));
    const smuggled = Buffer.concat([
      good.subarray(0, good.length - 8),
      Buffer.from([0x0b, 0x00, 0x0c, 0x01]),
      Buffer.from([0x00, 0x00, 0x00, 0x40]),
      Buffer.from('a'.repeat(64)),
      Buffer.from([0x0d, 0x00, 0x0e, 0x00]),
    ]);
    assert.throws(() => decodeDecisionRecordRowV2(new Uint8Array(smuggled)));
  });
});

describe('journal-t7 · spec (f) subjects and answers', () => {
  it('gives each subject vector a distinct digest, and an answer a digest no subject has', () => {
    const digests = SUBJECT_VECTOR_INPUTS.map(({ subject: s }) => subjectDigest(s));
    assert.equal(new Set(digests).size, digests.length);
    assert.ok(!digests.includes(answerDigest(ANSWER_VECTOR_INPUT)));
  });

  it('binds a subject to its room and its Builder command', () => {
    const base = subject(2);
    assert.notEqual(subjectDigest(base), subjectDigest({ ...base, roomId: `${base.roomId}x` }));
    assert.notEqual(subjectDigest(base), subjectDigest({ ...base, commandId: `${base.commandId}x` }));
  });

  it('refuses free text that still carries credential material, so redaction runs before the bytes are formed', () => {
    const shell = subject(2);
    assert.throws(() => encodeTypedSubject({ ...shell, commandText: `curl -H token:${PAT}` } as TypedSubject), /credential-shaped/);
    assert.throws(() => encodeTypedSubject({ ...subject(0), summary: `leaked ${PAT}` } as TypedSubject), /credential-shaped/);
    assert.throws(() => encodeTypedSubject({ ...subject(0), paths: [`x/${PAT}`] } as TypedSubject), /credential-shaped/);
    assert.throws(() => encodeDecisionAnswer({ ...ANSWER_VECTOR_INPUT, text: `use ${PAT}` }), /credential-shaped/);
  });

  it('withholds a field whole before encoding, and refuses an answer, so the bytes hold no seeded credential', () => {
    const dirty = { ...subject(2), commandText: `GITHUB_TOKEN=${PAT}  npm  publish --token ${PAT}` } as TypedSubject;
    const clean = withholdSubject(dirty);
    assert.equal(clean.subjectType === 'command' && clean.actionKind === 'shell' ? clean.commandText : '', WITHHELD_TEXT);
    const bytes = Buffer.from(encodeTypedSubject(clean)).toString('latin1');
    assert.ok(!bytes.includes(PAT), 'a seeded credential reached the subject bytes');
    assert.ok(textNeedsWithholding(`rotate ${PAT} first`));
    assert.throws(() => encodeDecisionAnswer({ ...ANSWER_VECTOR_INPUT, text: `rotate ${PAT} first` }), /credential-shaped/);
  });

  it('carries a field that needs no redaction exactly as given, and the marker passes its own test', () => {
    assert.equal(textNeedsWithholding(WITHHELD_TEXT), false);
    assert.equal(withholdText("it's npm  run build --verbose"), "it's npm  run build --verbose");
    const kept = withholdSubject({ ...subject(0), summary: 'a write outside scope', paths: ['docs/a.md', `x/${PAT}`] } as TypedSubject);
    assert.deepEqual(kept.subjectType === 'decision' ? [kept.summary, ...kept.paths] : [], ['a write outside scope', 'docs/a.md', WITHHELD_TEXT]);
    assert.doesNotThrow(() => encodeTypedSubject(kept));
  });

  it('keeps a command line spacing while redacting it, deterministically', () => {
    const line = `GITHUB_TOKEN=${PAT}  make  --token ${PAT} build`;
    const once = redactCommandLine(line);
    assert.equal(once, redactCommandLine(line));
    assert.ok(!textContainsCredentialMaterial(once));
    assert.ok(textContainsCredentialMaterial(line));
    assert.ok(textContainsCredentialMaterial(`echo Bearer ${'A'.repeat(40)}`) === textContainsCredentialMaterial(`Bearer ${'A'.repeat(40)}`));
    assert.equal(once.split(' ').length, line.split(' ').length);
    assert.equal(redactCommandLine('npm  run   build'), 'npm  run   build');
  });

  it('holds the type matrix: no stray field, closed reasons and categories, canonical token counts', () => {
    assert.throws(() => encodeTypedSubject({ ...subject(4), category: 'write' } as unknown as TypedSubject), /carries no category/);
    assert.throws(() => encodeTypedSubject({ ...subject(0), reason: 'OTHER' } as unknown as TypedSubject), /not a decision reason/);
    assert.throws(() => encodeTypedSubject({ ...subject(2), category: 'read' } as unknown as TypedSubject), /write, git, network or shell/);
    assert.throws(() => encodeTypedSubject({ ...subject(2), actionKind: 'file' } as unknown as TypedSubject), /not a command action kind/);
    assert.throws(() => encodeTypedSubject({ ...subject(5), tokensSpent: '01' } as TypedSubject), /not canonical/);
    assert.throws(() => encodeTypedSubject({ ...subject(5), tokenCeiling: '0' } as TypedSubject), /at least 1/);
    assert.throws(() => encodeTypedSubject({ ...subject(0), commandId: ' ' } as TypedSubject), /command_id must be non-empty/);
  });
});

describe('journal-t7 · a secret-bearing flag value never reaches the bytes (Tier-2 P2 at 630bbd3)', () => {
  const VALUE = 'fixture-value';
  const flagged = [
    `--password ${VALUE}`,
    `--password  ${VALUE}`,
    `--password\t${VALUE}`,
    `--password \n ${VALUE}`,
    `--password=${VALUE}`,
    `run --token  ${VALUE} --verbose`,
    `--api-key ${VALUE}`,
    `-secret ${VALUE}`,
  ];

  it('refuses each raw form at the encoders', () => {
    for (const text of flagged) {
      assert.throws(() => encodeDecisionAnswer({ ...ANSWER_VECTOR_INPUT, text }), /credential-shaped/, JSON.stringify(text));
      assert.throws(() => encodeTypedSubject({ ...subject(2), commandText: text } as TypedSubject), /credential-shaped/, JSON.stringify(text));
      assert.throws(() => encodeTypedSubject({ ...subject(0), summary: text } as TypedSubject), /credential-shaped/, JSON.stringify(text));
    }
  });

  it('withholds each through the constructor, whatever whitespace separates flag and value', () => {
    for (const text of flagged) {
      assert.ok(textNeedsWithholding(text), JSON.stringify(text));
      const shell = withholdSubject({ ...subject(2), commandText: text } as TypedSubject);
      assert.ok(!Buffer.from(encodeTypedSubject(shell)).toString('latin1').includes(VALUE));
    }
  });

  it('accepts whatever redaction returns, so redacting first never refuses (a battery)', () => {
    const battery = [
      ...flagged,
      `GITHUB_TOKEN=${PAT}  npm  publish`,
      `echo Bearer ${'A'.repeat(40)}`,
      `curl -H "token:${PAT}"`,
      '--password',
      '--password -x',
      '--password [REDACTED]',
      'nothing secret here,  with  doubled  spaces',
      '',
      '   ',
      `a\t\t--token\t\t${VALUE}\t\tb`,
    ];
    for (const text of battery) {
      const once = redactText(text);
      assert.equal(textContainsCredentialMaterial(once), false, JSON.stringify(text));
      assert.equal(once, redactText(text), 'deterministic');
      assert.ok(!once.includes(VALUE) && !once.includes(PAT), JSON.stringify(once));
    }
  });

  it('keeps the whitespace of a value it redacts', () => {
    assert.equal(redactText(`a  --password\t${VALUE}   b`), 'a  --password\t[REDACTED]   b');
    assert.equal(redactText('npm  run   build'), 'npm  run   build');
  });

  it('leaves the argv redaction and guard as they were', () => {
    assert.deepEqual(redactArgv(['--password', '', VALUE]), ['--password', '[REDACTED]', VALUE]);
    assert.equal(containsCredentialMaterial([`--password ${VALUE}`]), false);
  });
});

describe('journal-t7 · a quoted or escaped secret value is one value (confirmation P2 at 3a493fc)', () => {
  const HEAD = 'fixture';
  const TAIL = 'tailword';
  const quoted = [
    `--password "${HEAD} ${TAIL}"`,
    `--password '${HEAD} ${TAIL}'`,
    `--password  "${HEAD}   ${TAIL}"`,
    `--password="${HEAD} ${TAIL}"`,
    `--password='${HEAD} ${TAIL}'`,
    `DATABASE_URL="${HEAD} ${TAIL}"`,
    `GITHUB_TOKEN='${HEAD} ${TAIL}' npm publish`,
    `--password ${HEAD}\\ ${TAIL}`,
    `--password ${HEAD}"x ${TAIL}"`,
    `--token "${HEAD} \\"${TAIL}\\""`,
    `--password "${HEAD} ${TAIL}`,
    `run --api-key "${HEAD}\t${TAIL}" --verbose`,
  ];

  it('redacts the whole value, quotes and all, and the subject withholds it', () => {
    for (const text of quoted) {
      const once = redactText(text);
      assert.ok(!once.includes(HEAD) && !once.includes(TAIL), `${JSON.stringify(text)} -> ${JSON.stringify(once)}`);
      assert.equal(textContainsCredentialMaterial(once), false, JSON.stringify(once));
      const shell = withholdSubject({ ...subject(2), commandText: text } as TypedSubject);
      const bytes = Buffer.from(encodeTypedSubject(shell)).toString('latin1');
      assert.ok(!bytes.includes(HEAD) && !bytes.includes(TAIL), JSON.stringify(text));
      assert.throws(() => encodeDecisionAnswer({ ...ANSWER_VECTOR_INPUT, text }), /credential-shaped/);
    }
  });

  it('refuses each raw form at the encoders', () => {
    for (const text of quoted) {
      assert.throws(() => encodeTypedSubject({ ...subject(2), commandText: text } as TypedSubject), /credential-shaped/, JSON.stringify(text));
      assert.ok(textContainsCredentialMaterial(text), JSON.stringify(text));
    }
  });

  it('ends the value where the shell word ends, and keeps what follows', () => {
    assert.equal(redactText(`--password "${HEAD} ${TAIL}" --verbose  done`), '--password [REDACTED] --verbose  done');
    // The second pass's labelled-secret shape also takes `password=`, as it does for an unquoted inline value.
    assert.equal(redactText(`--password="${HEAD} ${TAIL}" next`), '--[REDACTED] next');
    assert.equal(redactText(`DATABASE_URL='${HEAD} ${TAIL}'  npm test`), 'DATABASE_URL=[REDACTED]  npm test');
  });

  it('reads no quote outside a secret value: an apostrophe in prose changes nothing', () => {
    assert.equal(redactText("it's the user's --password secretvalue, isn't it"), "it's the user's --password [REDACTED] isn't it");
    assert.equal(redactText("the user's \"quoted\" words stay"), "the user's \"quoted\" words stay");
    assert.equal(redactText('a "quoted phrase" and --verbose'), 'a "quoted phrase" and --verbose');
  });
});

describe('journal-t7 · every range is found in the text as written (second confirmation, three P2 at 5a7295f)', () => {
  it('ends an escaped value at its own end, so the words after it stay words', () => {
    assert.equal(redactText('--password fixture\\  Bearer fixtureabcdefghijklmn'), '--password [REDACTED] [REDACTED]');
    assert.equal(redactText('--password fixture\\  --verbose done'), '--password [REDACTED] --verbose done');
    assert.equal(redactText('DATABASE_URL=fixture\\  npm test'), 'DATABASE_URL=[REDACTED] npm test');
  });

  it('catches a shape that spans whitespace even where a flag takes its first word', () => {
    const text = '--password Bearer fixtureabcdefghijklmn';
    assert.equal(redactText(text), '--password [REDACTED]');
    const shell = withholdSubject({ ...subject(2), commandText: text } as TypedSubject);
    assert.ok(!Buffer.from(encodeTypedSubject(shell)).toString('latin1').includes('fixtureabcdefghijklmn'));
  });

  it('never returns text its own guard refuses, a private key after a flag included', () => {
    const text = '--password -----BEGIN PRIVATE KEY-----fixture-----END PRIVATE KEY-----suffix';
    const once = redactText(text);
    assert.equal(textContainsCredentialMaterial(once), false, once);
    assert.ok(!once.includes('fixture'), once);
    assert.doesNotThrow(() => encodeTypedSubject(withholdSubject({ ...subject(2), commandText: text } as TypedSubject)));
  });
});

describe('journal-t7 · a field is shown exactly as given, or withheld (third confirmation, two P2 at ee7e475)', () => {
  it('withholds a command whose redaction would drop a word, rather than show part of it', () => {
    const text = 'before --password= npm test';
    assert.ok(textNeedsWithholding(text));
    const shell = withholdSubject({ ...subject(2), commandText: text } as TypedSubject);
    assert.equal(shell.subjectType === 'command' && shell.actionKind === 'shell' ? shell.commandText : '', WITHHELD_TEXT);
  });

  it('withholds a value whose overlapping labels redaction cannot both match, and refuses it as an answer', () => {
    const text = 'before password=token: fixtureOnly after';
    assert.ok(textNeedsWithholding(text));
    const shell = withholdSubject({ ...subject(2), commandText: text } as TypedSubject);
    assert.ok(!Buffer.from(encodeTypedSubject(shell)).toString('latin1').includes('fixtureOnly'));
    const summary = withholdSubject({ ...subject(0), summary: text } as TypedSubject);
    assert.ok(!Buffer.from(encodeTypedSubject(summary)).toString('latin1').includes('fixtureOnly'));
    assert.throws(() => encodeDecisionAnswer({ ...ANSWER_VECTOR_INPUT, text }), /credential-shaped/);
  });

  it('refuses at the encoder any free text redaction would change, already-redacted text included', () => {
    for (const text of ['before [REDACTED] fixtureOnly password=x', '--password=fixture', 'DATABASE_URL=x']) {
      assert.throws(() => encodeTypedSubject({ ...subject(2), commandText: text } as TypedSubject), /credential-shaped/, text);
    }
  });
});

describe('journal-t7 · a generated battery: no planted secret survives, and redaction never refuses', () => {
  /** A small deterministic generator (mulberry32), so the battery is the same on every run. */
  function generator(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const SPACES = [' ', '  ', '\t', '\n', ' \t ', '   '];
  const FILLER = ['npm', 'run', 'build', '--verbose', '-x', "it's", "user's", '"a quoted phrase"', 'done.', 'path/to/file.ts', "'single'", 'x=1', '--', '-'];
  const FLAGS = ['--password', '--token', '--api-key', '-secret', '--credential', '--passwd'];
  const ENV = ['DATABASE_URL', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'PRIVATE_KEY'];

  /** One secret-bearing fragment and the planted strings in it that must not survive. */
  function secretFragment(pick: <T>(xs: readonly T[]) => T, n: number): { text: string; planted: string[] } {
    const a = `PLANTa${n}q`;
    const b = `PLANTb${n}q`;
    const sp = pick(SPACES);
    const forms: Array<() => { text: string; planted: string[] }> = [
      () => ({ text: `${pick(FLAGS)}${sp}${a}`, planted: [a] }),
      () => ({ text: `${pick(FLAGS)}${sp}"${a} ${b}"`, planted: [a, b] }),
      () => ({ text: `${pick(FLAGS)}${sp}'${a}  ${b}'`, planted: [a, b] }),
      () => ({ text: `${pick(FLAGS)}${sp}${a}\\ ${b}`, planted: [a, b] }),
      () => ({ text: `${pick(FLAGS)}${sp}${a}\\  ${b}`, planted: [a] }),
      () => ({ text: `${pick(FLAGS)}="${a} ${b}"`, planted: [a, b] }),
      () => ({ text: `${pick(FLAGS)}=${a}`, planted: [a] }),
      () => ({ text: `${pick(ENV)}=${a}`, planted: [a] }),
      () => ({ text: `${pick(ENV)}="${a} ${b}"`, planted: [a, b] }),
      () => ({ text: `${pick(ENV)}=${a}\\ ${b}`, planted: [a, b] }),
      () => ({ text: `Bearer${sp}${a}xxxxxxxxxxxxxxxxxxxx`, planted: [a] }),
      () => ({ text: `${pick(FLAGS)}${sp}Bearer ${a}xxxxxxxxxxxxxxxxxxxx`, planted: [a] }),
      () => ({ text: `ghp_${a}${'Q'.repeat(24)}`, planted: [a] }),
      () => ({ text: `postgres://user:${a}@host/db`, planted: [a] }),
      () => ({ text: `${pick(FLAGS)}${sp}-----BEGIN PRIVATE KEY-----${a}-----END PRIVATE KEY-----${b}`, planted: [a] }),
    ];
    return pick(forms)();
  }

  it('holds over four thousand generated texts', () => {
    const next = generator(20261201);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
    const fallbacks: string[] = [];
    for (let n = 0; n < 4000; n++) {
      const parts: string[] = [];
      const planted: string[] = [];
      const count = 1 + Math.floor(next() * 6);
      for (let k = 0; k < count; k++) {
        if (next() < 0.45) {
          const fragment = secretFragment(pick, n * 10 + k);
          parts.push(fragment.text);
          planted.push(...fragment.planted);
        } else {
          parts.push(pick(FILLER));
        }
      }
      const text = parts.map((part, k) => (k === 0 ? part : pick(SPACES) + part)).join('');
      const once = redactText(text);
      // A whole-value redaction of a text with words besides its secrets, and no private key in it.
      if (once === '[REDACTED]' && count > 1 && !text.includes('PRIVATE KEY')) fallbacks.push(text);
      assert.equal(textContainsCredentialMaterial(once), false, `guard refuses redactText's output for ${JSON.stringify(text)}: ${JSON.stringify(once)}`);
      for (const secret of planted) {
        assert.ok(!once.includes(secret), `${secret} survives in ${JSON.stringify(once)} from ${JSON.stringify(text)}`);
      }
      // What a subject carries: the text as given only where it holds no planted secret.
      const carried = withholdText(text);
      assert.ok(planted.length === 0 ? carried === text || carried === WITHHELD_TEXT : carried === WITHHELD_TEXT, JSON.stringify(text));
      assert.equal(redactText(text), once, 'deterministic');
    }
    // The whole-value fallback is a net, not the mechanism: outside a private key's tail, no text falls back to it.
    assert.deepEqual(fallbacks.slice(0, 3), [], `${fallbacks.length} texts fell back to a whole-value redaction`);
  });
});

describe('journal-t7 · the verifier reads the T7 acts (C7, C9; T7-COMMAND-ID B1, B2)', () => {
  it('passes the committed T7 chain under every rule', () => {
    const records = loadChain();
    const specs = specsOf();
    assert.equal(commandSpecOrderDefect(specs), null);
    assert.equal(decisionSpecOrderDefect(specs), null);
    assert.equal(t7ChainDefect(records), null);
    const groups = new Map<string, BoundEntry[]>();
    for (const record of records) {
      const group = groups.get(record.commandId) ?? [];
      group.push(record.decoded as BoundEntry);
      groups.set(record.commandId, group);
    }
    for (const [commandId, entries] of groups) assert.equal(boundDecisionDefect(entries), null, commandId);
  });

  it('refuses a BRJ:d:1 decision row after a BRJ:d:2 one', () => {
    assert.equal(decisionSpecOrderDefect([SPEC_ID_D, SPEC_ID_D2, SPEC_ID_D2]), null);
    assert.match(decisionSpecOrderDefect([SPEC_ID_D2, 'BRJ:c:2', SPEC_ID_D]) ?? '', /BRJ:d:1 decision row after a BRJ:d:2 one/);
    assert.equal(commandSpecOrderDefect(['BRJ:c:2', SPEC_ID_D2, 'BRJ:c:2']), null);
  });

  it('refuses a second T7 act for one request (C7)', () => {
    const records = loadChain();
    const approved = records[6] as ChainEntry;
    const again: ChainEntry = { ...approved, seq: '11', decoded: { recordClass: 'decision', row: { ...(approved.decoded.row as DecisionRecordRowV2), seq: '11', decision: 'command.denied' } } };
    const defect = t7ChainDefect([...records, again]);
    assert.equal(defect?.atSeq, '11');
    assert.match(defect?.reason ?? '', /C7: request evt_example_0412/);
  });

  it('refuses a T7 act whose command_id column names no Builder command journaled before it, or one of another room (B1)', () => {
    const records = loadChain();
    const act = records[6] as ChainEntry;
    const unknown = t7ChainDefect(records.map((r) => (r === act ? { ...r, commandId: 'cmd_example_9999' } : r)));
    assert.match(unknown?.reason ?? '', /not journaled before this act/);
    const planner = t7ChainDefect(records.map((r) => (r === act ? { ...r, commandId: 'cmd_example_0401' } : r)));
    assert.match(planner?.reason ?? '', /not journaled before this act/);
    const otherRoom = 'aaaaaaaa-0000-4000-8000-000000000499';
    const row = act.decoded.row as DecisionRecordRowV2;
    const moved: ChainEntry = {
      ...act,
      decoded: {
        recordClass: 'decision',
        row: { ...row, lifecycleEventRef: { roomId: otherRoom, eventId: row.lifecycleEventRef.eventId }, requestRef: { roomId: otherRoom, eventId: row.requestRef?.eventId ?? '' } },
      },
    };
    assert.match(t7ChainDefect(records.map((r) => (r === act ? moved : r)))?.reason ?? '', /is not of room/);
  });

  it('refuses any decision for a room after its founder.cancel, across commands (B2)', () => {
    const records = loadChain();
    const plan = records[2] as ChainEntry;
    const cancel: ChainEntry = {
      seq: '3',
      commandId: plan.commandId,
      decoded: {
        recordClass: 'decision',
        row: { ...(plan.decoded.row as DecisionRecordRowV2), decision: 'founder.cancel' },
      },
    };
    const defect = t7ChainDefect(records.map((r) => (r === plan ? cancel : r)));
    assert.equal(defect?.atSeq, '7');
    assert.match(defect?.reason ?? '', /was cancelled at seq 3/);
  });

  it('refuses a T7 act bound to a planner command, and does not count T7 acts as plan decisions', () => {
    const records = loadChain();
    const plannerGroup = records.filter((r) => r.commandId === 'cmd_example_0401').map((r) => r.decoded as BoundEntry);
    const t7 = (records[6] as ChainEntry).decoded as BoundEntry;
    assert.match(boundDecisionDefect([...plannerGroup, t7])?.reason ?? '', /bound to the Builder command/);
    const builderGroup = records.filter((r) => r.commandId === 'cmd_example_0402').map((r) => r.decoded as BoundEntry);
    assert.ok(builderGroup.filter((e) => e.recordClass === 'decision').length >= 3);
    assert.equal(boundDecisionDefect(builderGroup), null);
  });
});

/**
 * A second writer for each new spec, from the spec documents' tables byte by
 * byte rather than through the encoders' helpers, so the committed vectors
 * are held to the documents and not only to the implementation that
 * generated them (contract §6.2: two conforming implementations, byte-
 * identical forms).
 */
describe('journal-t7 · an independent writer reproduces the committed vectors from the specs', () => {
  const lp = (value: string): Buffer => {
    const body = Buffer.from(value, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, body]);
  };
  const str = (tag: number, value: string | undefined): Buffer =>
    value === undefined ? Buffer.of(tag, 0x00) : Buffer.concat([Buffer.of(tag, 0x01), lp(value)]);
  const pair = (tag: number, value: { roomId: string; eventId: string } | undefined): Buffer =>
    value === undefined ? Buffer.of(tag, 0x00) : Buffer.concat([Buffer.of(tag, 0x01), lp(value.roomId), lp(value.eventId)]);
  const arr = (tag: number, values: readonly string[] | undefined): Buffer => {
    if (values === undefined) return Buffer.of(tag, 0x00);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(values.length);
    return Buffer.concat([Buffer.of(tag, 0x01), count, ...values.map(lp)]);
  };

  /** `serialization-d-decision-row-v2.md`: version 1's ten fields, then 0x0b to 0x0e. */
  const decisionV2 = (row: DecisionRecordRowV2): Buffer =>
    Buffer.concat([
      lp('BRJ:d:2'),
      str(0x01, 'decision'),
      str(0x02, row.seq),
      str(0x03, row.decision),
      str(0x04, row.actorId),
      str(0x05, row.recordedState),
      str(0x06, row.priorState),
      str(0x07, row.planHash),
      str(0x08, row.authorizationRef),
      pair(0x09, row.lifecycleEventRef),
      str(0x0a, row.recordedAt),
      pair(0x0b, row.requestRef),
      str(0x0c, row.subjectDigest),
      str(0x0d, row.answerDigest),
      str(0x0e, row.newTokenCeiling),
    ]);

  /** `serialization-f-subject.md`, the subject form: every tag 0x01 to 0x0f, in order. */
  const subjectBytes = (s: Record<string, unknown>): Buffer =>
    Buffer.concat([
      lp('BRJ:f:1'),
      str(0x01, 'subject'),
      str(0x02, s.subjectType as string),
      str(0x03, s.roomId as string),
      str(0x04, s.commandId as string),
      str(0x05, s.reason as string | undefined),
      str(0x06, s.summary as string | undefined),
      arr(0x07, s.paths as readonly string[] | undefined),
      str(0x08, s.actionKind as string | undefined),
      str(0x09, s.category as string | undefined),
      str(0x0a, s.commandText as string | undefined),
      str(0x0b, s.destination as string | undefined),
      str(0x0c, s.tokenCeiling as string | undefined),
      str(0x0d, s.tokensSpent as string | undefined),
      str(0x0e, s.tokensReserved as string | undefined),
      str(0x0f, s.tokensRequested as string | undefined),
    ]);

  it('writes every committed BRJ:d:2 vector', () => {
    const parsed = JSON.parse(readFileSync(`${vectorsDir}decision-row-v2.json`, 'utf8')) as {
      vectors: { name: string; input: DecisionRecordRowV2; canonical_hex: string }[];
    };
    assert.equal(parsed.vectors.length, DECISION_V2_VECTOR_ROWS.length);
    for (const vector of parsed.vectors) {
      assert.equal(decisionV2(vector.input).toString('hex'), vector.canonical_hex, vector.name);
    }
  });

  it('writes every committed BRJ:f:1 subject and answer', () => {
    const parsed = JSON.parse(readFileSync(`${vectorsDir}subject.json`, 'utf8')) as {
      subjects: { name: string; input: Record<string, unknown>; canonical_hex: string }[];
      answers: { name: string; input: { requestRef: { roomId: string; eventId: string }; text: string }; canonical_hex: string }[];
    };
    assert.equal(parsed.subjects.length, SUBJECT_VECTOR_INPUTS.length);
    for (const vector of parsed.subjects) {
      assert.equal(subjectBytes(vector.input).toString('hex'), vector.canonical_hex, vector.name);
    }
    for (const vector of parsed.answers) {
      const written = Buffer.concat([lp('BRJ:f:1'), str(0x01, 'answer'), pair(0x10, vector.input.requestRef), str(0x11, vector.input.text)]);
      assert.equal(written.toString('hex'), vector.canonical_hex, vector.name);
    }
  });
});
