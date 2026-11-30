/**
 * Scope confinement for the Builder (Phase 5 build step 2;
 * FOUNDER-ACT-20261129-BR-PHASE5-STEP2 A4 and B2).
 *
 * The Builder works only inside the approved plan's canonical scope paths
 * (Phase 5 authorization, Part C; executor ruling B4 and B8). This module is
 * the Gateway's half of that rule, in three parts:
 *
 *   - `approvedScope` turns an approved plan into a `BuildScope`, and only a
 *     plan whose recomputed `plan_hash` (contract (b), `planHash`) is the hash
 *     T5 bound: a plan that no longer matches yields no scope, so no worktree
 *     and no write can come from it;
 *   - `checkWrite` decides one requested write against the scope by the path
 *     policy of DEC-20260827-01 section 3.1, consumed at MadBridge pin
 *     7d37a61 (`assertWithinAllowedPath`): containment in the worktree, no
 *     `..`, no symbolic link on the way, then a match against the scope;
 *   - `inScope` decides one repository-relative path that has changed, for the
 *     worktree inspection in `build-worktree.ts`.
 *
 * A scope path names exactly the file or directory it spells (canonical form,
 * `contracts/src/scope.ts`): a path is in scope when it is a scope path or lies
 * under one. `src` covers `src/a.ts`; it does not cover `src2/a.ts`.
 *
 * NOTHING UNDER `.git`. A path with a `.git` segment, in any letter case
 * (macOS volumes are case-insensitive), is never in scope, even when a scope
 * path names it: the repository's own metadata is not a file the plan may
 * change, and the Gateway reads that metadata to inspect the worktree.
 *
 * Everything here refuses rather than throws, and every refusal says why.
 * Reporting a refusal to the Founder through T6 is step 3; running the
 * Builder is step 4.
 */

import { checkScopePaths } from '../../contracts/src/scope.js';
import { planHash, type CanonicalDocument } from '../../journal/src/plandoc.js';
import { assertWithinAllowedPath } from '../../madbridge-consumed/src/policy/path-policy.js';

/** A repository named as GitHub names one: `owner/name`. */
export const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
/** A full, lowercase SHA-1 commit id. */
export const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
const PLAN_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** What the Gateway holds of an approved plan: the document and the `plan_hash` T5 bound. */
export interface ApprovedPlan {
  readonly document: CanonicalDocument;
  readonly planHash: string;
}

/** The scope a build runs under. Only `approvedScope` makes one. */
export interface BuildScope {
  readonly planHash: string;
  readonly repository: string;
  readonly baseSha: string;
  readonly scopePaths: readonly string[];
}

export type ScopeRefusal =
  | 'plan_hash_mismatch'
  | 'plan_unreadable'
  | 'scope_not_canonical'
  | 'path_outside_scope'
  | 'path_in_git_metadata';

export type ScopeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly refusal: ScopeRefusal; readonly detail: string };

const brand = new WeakSet<BuildScope>();

function refuse<T>(refusal: ScopeRefusal, detail: string): ScopeResult<T> {
  return { ok: false, refusal, detail };
}

/**
 * The scope of an approved plan, or why there is none. The hash is checked
 * first: nothing is read from a document that is not the one T5 approved.
 */
export function approvedScope(plan: ApprovedPlan): ScopeResult<BuildScope> {
  if (plan === null || typeof plan !== 'object') return refuse('plan_unreadable', 'no plan');
  const bound = plan.planHash;
  if (typeof bound !== 'string' || !PLAN_HASH_PATTERN.test(bound)) {
    return refuse('plan_unreadable', 'the bound plan_hash is not a lowercase SHA-256');
  }
  let actual: string;
  try {
    actual = planHash(plan.document);
  } catch (error) {
    return refuse('plan_unreadable', `the plan has no canonical form: ${describe(error)}`);
  }
  if (actual !== bound) return refuse('plan_hash_mismatch', `the plan hashes to ${actual}, not the bound ${bound}`);

  const document = plan.document as Readonly<Record<string, unknown>>;
  const repository = document['repository'];
  const baseSha = document['base_sha'];
  const scopePaths = document['scope_paths'];
  if (typeof repository !== 'string' || !REPOSITORY_PATTERN.test(repository)) {
    return refuse('plan_unreadable', 'the plan names no repository as owner/name');
  }
  if (typeof baseSha !== 'string' || !FULL_SHA_PATTERN.test(baseSha)) {
    return refuse('plan_unreadable', 'the plan names no full base commit');
  }
  if (!Array.isArray(scopePaths) || !scopePaths.every((path): path is string => typeof path === 'string')) {
    return refuse('scope_not_canonical', 'the plan has no list of scope paths');
  }
  const verdict = checkScopePaths(scopePaths);
  if (!verdict.ok) {
    return refuse('scope_not_canonical', verdict.index === null ? verdict.reason : `scope path ${verdict.index}: ${verdict.reason}`);
  }
  const scope: BuildScope = Object.freeze({
    planHash: bound,
    repository,
    baseSha,
    scopePaths: Object.freeze([...scopePaths]),
  });
  brand.add(scope);
  return { ok: true, value: scope };
}

/** Whether `scope` came from `approvedScope`, and so from a plan whose hash matched. */
export function isApprovedScope(scope: unknown): scope is BuildScope {
  return typeof scope === 'object' && scope !== null && brand.has(scope as BuildScope);
}

/** Whether any segment of a slash-separated path is `.git`, in any letter case. */
export function touchesGitMetadata(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.git');
}

/** The characters a JavaScript `.` does not match without the dotall flag. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/**
 * Whether a changed, repository-relative POSIX path lies in scope. Pure: it
 * reads no file. The path must already be relative (the inspection produces
 * only such paths); anything else is outside.
 *
 * It agrees with `checkWrite`: the consumed policy matches `<scope path>/**`
 * as `.*` without the dotall flag, so a line terminator anywhere under a scope
 * path never matches there, and is not in scope here either. A scope path
 * itself holds no `\n` or `\r` (canonical form), and is matched literally by
 * both.
 */
export function inScope(scope: BuildScope, path: string): boolean {
  if (!isApprovedScope(scope)) return false;
  if (typeof path !== 'string' || path.length === 0 || path.startsWith('/') || touchesGitMetadata(path)) return false;
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  return scope.scopePaths.some(
    (scopePath) =>
      path === scopePath || (path.startsWith(`${scopePath}/`) && !LINE_TERMINATOR.test(path.slice(scopePath.length + 1))),
  );
}

/**
 * The patterns the consumed path policy matches a write against: each scope
 * path itself, and everything under it. Canonical scope paths hold no glob
 * character, so each pattern means only what it spells.
 */
export function scopePatterns(scope: BuildScope): readonly string[] {
  return scope.scopePaths.flatMap((path) => [path, `${path}/**`]);
}

/**
 * Whether the Builder may write `requestedPath` in the worktree at
 * `worktreeRoot`, which must be absolute. The answer is the consumed path
 * policy's (containment, traversal, symbolic links, then the scope), with the
 * `.git` rule ahead of it.
 */
export function checkWrite(scope: BuildScope, worktreeRoot: string, requestedPath: string): ScopeResult<string> {
  if (!isApprovedScope(scope)) return refuse('scope_not_canonical', 'not a scope made from an approved plan');
  if (typeof requestedPath !== 'string' || requestedPath.length === 0) return refuse('path_outside_scope', 'no path');
  if (touchesGitMetadata(requestedPath)) return refuse('path_in_git_metadata', `${requestedPath} is repository metadata`);
  try {
    assertWithinAllowedPath(requestedPath, scopePatterns(scope), worktreeRoot);
  } catch (error) {
    return refuse('path_outside_scope', `${requestedPath}: ${describe(error)}`);
  }
  return { ok: true, value: requestedPath };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
