/**
 * The T6 requests and the Founder's T7 acts: the vocabulary the control
 * plane's two governed paths share with the journal store
 * (FOUNDER-RULING-20261117-BR-JOURNAL-PHASE5, Part C; contract §7.7, §8.3).
 *
 * A T6 request is a lifecycle entry, not a journal record (C4). Its stored
 * payload carries one member of its own, `t6`, holding the typed subject as
 * carried (each free-text field as given, or withheld whole), the subject's
 * digest under spec (f) and the Builder command the request arose in (C2). A
 * T7 act's lifecycle entry carries `t7`: the request it answers, that
 * request's subject digest, and for `decision.answered` the answer as given
 * and its digest, for `ceiling.raised` the new ceiling. The
 * act's decision record (spec (d) v2) carries the same digests, and its
 * stored `command_id` column the Builder command the request names
 * (T7-COMMAND-ID B1). Pure: no I/O.
 */

import {
  SUBJECT_TYPES,
  isHex64,
  type SubjectType,
  type T7DecisionEvent,
  type TypedSubject,
} from '../../journal/src/index.js';

export const T6_EVENTS = ['decision.requested', 'command.queued', 'ceiling.exceeded'] as const;
export type T6Event = (typeof T6_EVENTS)[number];

export function isT6Event(value: string): value is T6Event {
  return (T6_EVENTS as readonly string[]).includes(value);
}

/** The subject type each T6 event carries (C2). */
export const T6_SUBJECT_TYPE: Readonly<Record<T6Event, SubjectType>> = {
  'decision.requested': 'decision',
  'command.queued': 'command',
  'ceiling.exceeded': 'ceiling',
};

/** The T7 acts that answer each T6 event (C5). */
export const T7_ANSWERS: Readonly<Record<T6Event, readonly T7DecisionEvent[]>> = {
  'decision.requested': ['decision.answered'],
  'command.queued': ['command.approved', 'command.denied'],
  'ceiling.exceeded': ['ceiling.raised'],
};

/** Whether `act` answers a request recorded as `request`. */
export function answers(act: T7DecisionEvent, request: T6Event): boolean {
  return T7_ANSWERS[request].includes(act);
}

/** The payload member of a T6 lifecycle entry, and of a T7 entry. */
export const T6_PAYLOAD_MEMBER = 't6';
export const T7_PAYLOAD_MEMBER = 't7';

/** The evidence kind naming a typed subject's digest on a T6 or T7 entry. */
export const T6_SUBJECT_EVIDENCE = 't6_subject';
/** The evidence kind naming the Founder's answer digest on `decision.answered`. */
export const T7_ANSWER_EVIDENCE = 'founder_answer';

/** Who proposed a Gateway-originated request: the Gateway and runtime room of the room's binding (C3). */
export interface T6Proposer {
  readonly gatewayId: string;
  readonly runtimeRoomId: string;
}

/** The `t6` member of a T6 lifecycle entry's stored payload. */
export interface T6RequestPayload {
  /** The typed subject as carried, withheld where it must be before its digest was formed. */
  readonly subject: TypedSubject;
  /** SHA-256 of the subject's canonical bytes (spec (f)), 64 lowercase hex. */
  readonly subjectDigest: string;
  /** The Builder command the request arose in (C2); the T7 row's `command_id` (T7-COMMAND-ID B1). */
  readonly builderCommandId: string;
  /** Present on `decision.requested` and `command.queued`; absent on `ceiling.exceeded`, which the control plane records itself. */
  readonly proposer?: T6Proposer;
}

/** The `t7` member of a T7 lifecycle entry's stored payload. */
export interface T7ActPayload {
  readonly requestId: string;
  readonly subjectDigest: string;
  /** `decision.answered` only: the Founder's answer, exactly as given. */
  readonly answer?: string;
  readonly answerDigest?: string;
  /** `ceiling.raised` only: the new per-room token ceiling, canonical ASCII decimal. */
  readonly newTokenCeiling?: string;
}

/**
 * Read a stored `t6` member back, or `null` when it is not one. The store's
 * JSON is the control plane's own writing, so a member that does not read is
 * an integrity finding for the caller to refuse on, never a value to repair.
 */
export function readT6Payload(value: unknown): T6RequestPayload | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const subject = v['subject'];
  if (typeof subject !== 'object' || subject === null || Array.isArray(subject)) return null;
  const s = subject as Record<string, unknown>;
  if (!(SUBJECT_TYPES as readonly unknown[]).includes(s['subjectType'])) return null;
  if (typeof s['roomId'] !== 'string' || typeof s['commandId'] !== 'string') return null;
  if (typeof v['subjectDigest'] !== 'string' || !isHex64(v['subjectDigest'])) return null;
  if (typeof v['builderCommandId'] !== 'string' || v['builderCommandId'] === '') return null;
  if (s['commandId'] !== v['builderCommandId']) return null;
  return value as T6RequestPayload;
}
