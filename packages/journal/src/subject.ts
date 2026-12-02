/**
 * Serialization contract (f) — the typed subject of a T6 request, and the
 * Founder's answer to a decision.
 *
 * Spec: `packages/journal/specs/serialization-f-subject.md`, version 1
 * (`BRJ:f:1`). A T6 request (`decision.requested`, `command.queued`,
 * `ceiling.exceeded`) carries a typed subject of one of three types,
 * `decision`, `command` or `ceiling`; the subject's digest is SHA-256 over
 * these canonical bytes, and the Founder's T7 act names it exactly
 * (contract §2, §6.2(f), §8.3; FOUNDER-RULING-20261117-BR-JOURNAL-PHASE5
 * C2, C6). The answer to a `decision.requested` is hashed the same way under
 * the same spec, as its own form, so no subject's bytes can equal an
 * answer's.
 *
 * Redaction runs before the bytes are formed (§13 C2), as withholding: a
 * free-text field is carried exactly as given, or not at all
 * (FOUNDER-ACT-20261201-BR-PHASE5-STEP3 review; the Founder's answer of
 * 2026-12-02 in the builder's session, "Withhold whole field"). Where
 * `redactText` would change a value in any way, the value may carry
 * credential material, and a subject carries the fixed `WITHHELD_TEXT` in
 * its place (`withholdSubject`, the constructor callers use). The Founder is
 * never shown part of a command, nor any part of a secret in a shape
 * `redactText` recognises; a secret in a shape it does not recognise is
 * carried as given, so withholding is exactly as strong as `redactText`. The
 * Founder's answer is never altered: an answer redaction would change is
 * refused. The
 * encoders refuse every free-text value redaction would change, so nothing
 * else can reach the bytes by another path.
 *
 * The subject names its room and the Builder command it arose in, so one
 * request's digest cannot stand for another room's or another command's.
 */
import {
  arrayField,
  concatBytes,
  lpString,
  pairField,
  requireString,
  requireStringArray,
  sha256Hex,
  stringField,
} from './bytes.js';
import type { LifecycleEventRef } from './event-row.js';
import { redactText } from './redact.js';

export const SPEC_ID_F = 'BRJ:f:1';

/** The two forms spec (f) encodes. The form is the first field, so a subject and an answer never share bytes. */
export const SUBJECT_FORM = 'subject';
export const ANSWER_FORM = 'answer';

/** The three typed-subject types (§13 C2). */
export const SUBJECT_TYPES = ['decision', 'command', 'ceiling'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];

/**
 * The reasons a decision subject may carry. `MATERIAL_PLAN_DRIFT` is the one
 * the Phase 5 authorization's Part C and §13 C2 name: a change outside the
 * approved plan's scope paths, or a material change from the plan. A reason
 * outside this set has no `BRJ:f:1` form; adding one is a new spec version.
 */
export const DECISION_REASONS = ['MATERIAL_PLAN_DRIFT'] as const;
export type DecisionReason = (typeof DECISION_REASONS)[number];

/**
 * The two kinds of action a command subject holds for the Founder
 * (FOUNDER-ACT-20261201-BR-PHASE5-STEP3-AMENDMENT-1 B2(b), signed
 * 2026-12-01, signed copy SHA-256 9abaab1c…936e): a shell command
 * the consumed `classifyCommand` sorts as `write`, `git`, `network` or
 * `shell`, and a network call to an allowlisted destination.
 */
export const COMMAND_ACTION_KINDS = ['shell', 'network'] as const;
export type CommandActionKind = (typeof COMMAND_ACTION_KINDS)[number];

/** The `classifyCommand` categories a held shell command can carry. */
export const HELD_SHELL_CATEGORIES = ['write', 'git', 'network', 'shell'] as const;
export type HeldShellCategory = (typeof HELD_SHELL_CATEGORIES)[number];

/** Canonical ASCII decimal: zero, or no leading zero. Token counts. */
const TOKEN_COUNT_PATTERN = /^(0|[1-9][0-9]*)$/;

interface SubjectBase {
  /** The lifecycle room the request is of. */
  readonly roomId: string;
  /** The Builder command the request arose in (§13 C2, C3). */
  readonly commandId: string;
}

export interface DecisionSubject extends SubjectBase {
  readonly subjectType: 'decision';
  readonly reason: DecisionReason;
  /** What the Founder is asked, redacted. */
  readonly summary: string;
  /** The worktree-relative paths the decision concerns, in recorded order, redacted; may be empty. */
  readonly paths: readonly string[];
}

export interface ShellCommandSubject extends SubjectBase {
  readonly subjectType: 'command';
  readonly actionKind: 'shell';
  readonly category: HeldShellCategory;
  /** The command line, redacted. */
  readonly commandText: string;
}

export interface NetworkCommandSubject extends SubjectBase {
  readonly subjectType: 'command';
  readonly actionKind: 'network';
  /** The destination, redacted. */
  readonly destination: string;
}

export type CommandSubject = ShellCommandSubject | NetworkCommandSubject;

export interface CeilingSubject extends SubjectBase {
  readonly subjectType: 'ceiling';
  /** The room's per-room token ceiling when the request was recorded. */
  readonly tokenCeiling: string;
  readonly tokensSpent: string;
  readonly tokensReserved: string;
  readonly tokensRequested: string;
}

export type TypedSubject = DecisionSubject | CommandSubject | CeilingSubject;

/** The Founder's answer to one `decision.requested` (§13 C5: `decision.answered` carries its digest). */
export interface DecisionAnswer {
  /** The T6 request the answer is to: its room id and lifecycle event id. */
  readonly requestRef: LifecycleEventRef;
  /** The answer, exactly as given: one `redactText` would change is refused, never altered. */
  readonly text: string;
}

const TAG_FORM = 0x01;
const TAG_SUBJECT_TYPE = 0x02;
const TAG_ROOM_ID = 0x03;
const TAG_COMMAND_ID = 0x04;
const TAG_REASON = 0x05;
const TAG_SUMMARY = 0x06;
const TAG_PATHS = 0x07;
const TAG_ACTION_KIND = 0x08;
const TAG_CATEGORY = 0x09;
const TAG_COMMAND_TEXT = 0x0a;
const TAG_DESTINATION = 0x0b;
const TAG_TOKEN_CEILING = 0x0c;
const TAG_TOKENS_SPENT = 0x0d;
const TAG_TOKENS_RESERVED = 0x0e;
const TAG_TOKENS_REQUESTED = 0x0f;
const TAG_REQUEST_REF = 0x10;
const TAG_ANSWER_TEXT = 0x11;

function requireNonEmpty(field: string, value: unknown): asserts value is string {
  requireString(field, value);
  if (value.trim() === '') throw new RangeError(`${field} must be non-empty`);
}

/**
 * A free-text value the bytes may carry: one `redactText` would leave as it
 * is. Any other may carry credential material, and is withheld or refused
 * before the bytes are formed (§13 C2).
 */
function requireShowable(field: string, value: string): void {
  if (textNeedsWithholding(value)) {
    throw new RangeError(`${field} carries credential-shaped material: a free-text field is carried exactly as given, or withheld`);
  }
}

function requireTokenCount(field: string, value: unknown): asserts value is string {
  requireString(field, value);
  if (!TOKEN_COUNT_PATTERN.test(value)) throw new RangeError(`${field} is not canonical ASCII decimal: ${value}`);
}

function validateSubject(subject: TypedSubject): void {
  const type = String((subject as { subjectType?: unknown }).subjectType);
  if (!(SUBJECT_TYPES as readonly string[]).includes(type)) throw new RangeError(`not a subject type: ${type}`);
  requireNonEmpty('room_id', subject.roomId);
  requireNonEmpty('command_id', subject.commandId);
  const fields = subject as unknown as Record<string, unknown>;
  const allowed: Record<SubjectType | 'shell' | 'network', readonly string[]> = {
    decision: ['subjectType', 'roomId', 'commandId', 'reason', 'summary', 'paths'],
    command: [],
    ceiling: ['subjectType', 'roomId', 'commandId', 'tokenCeiling', 'tokensSpent', 'tokensReserved', 'tokensRequested'],
    shell: ['subjectType', 'roomId', 'commandId', 'actionKind', 'category', 'commandText'],
    network: ['subjectType', 'roomId', 'commandId', 'actionKind', 'destination'],
  };
  let shape: readonly string[];
  if (subject.subjectType === 'decision') {
    if (!(DECISION_REASONS as readonly string[]).includes(subject.reason)) {
      throw new RangeError(`not a decision reason ${SPEC_ID_F} encodes: ${String(subject.reason)}`);
    }
    requireNonEmpty('summary', subject.summary);
    requireShowable('summary', subject.summary);
    requireStringArray('paths', subject.paths);
    for (const path of subject.paths) {
      requireNonEmpty('paths[]', path);
      requireShowable('paths[]', path);
    }
    shape = allowed.decision;
  } else if (subject.subjectType === 'command') {
    if (subject.actionKind === 'shell') {
      if (!(HELD_SHELL_CATEGORIES as readonly string[]).includes(subject.category)) {
        throw new RangeError(`a held shell command's category is write, git, network or shell: ${String(subject.category)}`);
      }
      requireNonEmpty('command_text', subject.commandText);
      requireShowable('command_text', subject.commandText);
      shape = allowed.shell;
    } else if (subject.actionKind === 'network') {
      requireNonEmpty('destination', subject.destination);
      requireShowable('destination', subject.destination);
      shape = allowed.network;
    } else {
      throw new RangeError(`not a command action kind: ${String((subject as { actionKind?: unknown }).actionKind)}`);
    }
  } else {
    requireTokenCount('token_ceiling', subject.tokenCeiling);
    requireTokenCount('tokens_spent', subject.tokensSpent);
    requireTokenCount('tokens_reserved', subject.tokensReserved);
    requireTokenCount('tokens_requested', subject.tokensRequested);
    if (subject.tokenCeiling === '0') throw new RangeError('token_ceiling is at least 1');
    shape = allowed.ceiling;
  }
  for (const key of Object.keys(fields)) {
    if (!shape.includes(key) && fields[key] !== undefined) {
      throw new RangeError(`a ${type} subject carries no ${key} (spec (f) type matrix)`);
    }
  }
}

/**
 * Canonical byte sequence of a typed subject, spec (f) v1. Every tag of the
 * subject form appears, present or absent by the type matrix, in tag order.
 */
export function encodeTypedSubject(subject: TypedSubject): Uint8Array {
  validateSubject(subject);
  const d = subject.subjectType === 'decision' ? subject : undefined;
  const shell = subject.subjectType === 'command' && subject.actionKind === 'shell' ? subject : undefined;
  const network = subject.subjectType === 'command' && subject.actionKind === 'network' ? subject : undefined;
  const c = subject.subjectType === 'ceiling' ? subject : undefined;
  return concatBytes([
    lpString(SPEC_ID_F),
    stringField(TAG_FORM, SUBJECT_FORM),
    stringField(TAG_SUBJECT_TYPE, subject.subjectType),
    stringField(TAG_ROOM_ID, subject.roomId),
    stringField(TAG_COMMAND_ID, subject.commandId),
    stringField(TAG_REASON, d?.reason),
    stringField(TAG_SUMMARY, d?.summary),
    d === undefined ? Uint8Array.of(TAG_PATHS, 0x00) : arrayField(TAG_PATHS, d.paths),
    stringField(TAG_ACTION_KIND, subject.subjectType === 'command' ? subject.actionKind : undefined),
    stringField(TAG_CATEGORY, shell?.category),
    stringField(TAG_COMMAND_TEXT, shell?.commandText),
    stringField(TAG_DESTINATION, network?.destination),
    stringField(TAG_TOKEN_CEILING, c?.tokenCeiling),
    stringField(TAG_TOKENS_SPENT, c?.tokensSpent),
    stringField(TAG_TOKENS_RESERVED, c?.tokensReserved),
    stringField(TAG_TOKENS_REQUESTED, c?.tokensRequested),
  ]);
}

/** `subject_digest`: SHA-256 over the subject's canonical bytes, 64 lowercase hex (contract §6.2). */
export function subjectDigest(subject: TypedSubject): string {
  return sha256Hex(encodeTypedSubject(subject));
}

function validateAnswer(answer: DecisionAnswer): void {
  requireNonEmpty('request_ref.room_id', answer.requestRef?.roomId);
  requireNonEmpty('request_ref.event_id', answer.requestRef?.eventId);
  requireNonEmpty('text', answer.text);
  requireShowable('text', answer.text);
  for (const key of Object.keys(answer)) {
    if (key !== 'requestRef' && key !== 'text' && (answer as unknown as Record<string, unknown>)[key] !== undefined) {
      throw new RangeError(`an answer carries no ${key} (spec (f))`);
    }
  }
}

/** Canonical byte sequence of the Founder's answer to a decision, spec (f) v1, answer form. */
export function encodeDecisionAnswer(answer: DecisionAnswer): Uint8Array {
  validateAnswer(answer);
  return concatBytes([
    lpString(SPEC_ID_F),
    stringField(TAG_FORM, ANSWER_FORM),
    pairField(TAG_REQUEST_REF, { first: answer.requestRef.roomId, second: answer.requestRef.eventId }),
    stringField(TAG_ANSWER_TEXT, answer.text),
  ]);
}

/** The answer digest `decision.answered` carries: SHA-256 over the answer's canonical bytes. */
export function answerDigest(answer: DecisionAnswer): string {
  return sha256Hex(encodeDecisionAnswer(answer));
}

/** What a subject carries in place of a free-text value that may hold credential material. */
export const WITHHELD_TEXT = '[withheld: credential material]';

/**
 * True when `redactText` would change `value` in any way: the value carries,
 * or may carry, credential material, so it is withheld from a subject and
 * refused as an answer.
 */
export function textNeedsWithholding(value: string): boolean {
  return redactText(value) !== value;
}

/** `value` exactly as given, or `WITHHELD_TEXT` when redaction would change it. */
export function withholdText(value: string): string {
  return textNeedsWithholding(value) ? WITHHELD_TEXT : value;
}

/**
 * Withhold every free-text field of a subject that may carry credential
 * material, then return it: the constructor callers use (§13 C2). Each
 * field is withheld whole, never in part, and each path on its own.
 */
export function withholdSubject(subject: TypedSubject): TypedSubject {
  if (subject.subjectType === 'decision') {
    return { ...subject, summary: withholdText(subject.summary), paths: subject.paths.map((p) => withholdText(p)) };
  }
  if (subject.subjectType === 'command') {
    return subject.actionKind === 'shell'
      ? { ...subject, commandText: withholdText(subject.commandText) }
      : { ...subject, destination: withholdText(subject.destination) };
  }
  return subject;
}
