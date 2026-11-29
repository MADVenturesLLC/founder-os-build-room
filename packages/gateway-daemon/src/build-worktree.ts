/**
 * The Builder's worktree manager (Phase 5 build step 2;
 * FOUNDER-ACT-20261129-BR-PHASE5-STEP2 A4 and B2; executor ruling C3, D1 and
 * D2; DEC-20260827-01 section 3.1).
 *
 * WHAT IT MAKES. For a runtime room the Gateway holds bound to a lifecycle
 * room, one worktree: `<worktreeParent>/<runtimeRoomId>`, a fresh clone of the
 * target repository at the approved plan's base commit, on a local branch
 * `buildroom-run`. The clone is `git init` and a shallow fetch of that one
 * commit by URL, as the Planner's checkout is made, so the repository has no
 * remote at all: there is no remote URL to carry a credential and nothing to
 * push to. git runs with none of the Gateway user's configuration
 * (`childEnvironment`, with its `credential.helper=` and isolated `HOME`).
 *
 * WHERE IT REFUSES TO MAKE ONE. Only a scope `approvedScope` made (so only from
 * a plan whose hash is the one T5 bound), only for the one repository of the
 * executor ruling's D1, only for a runtime room `isBound` answers for, only
 * one per runtime room, never in a directory that already exists, and never in,
 * above or from the Gateway's own directory or the checkout the Gateway runs
 * from (D2): the parent is compared by real path with both, and a `file:`
 * source is held to the same rule. A fetch URL carrying a user name or a
 * password is refused.
 *
 * ONE WRITER. Each worktree is held under the ownership machine of section 3.1
 * (`transitionOwnership`, consumed at MadBridge pin 7d37a61): `prepare` acquires
 * it for the run's execution id, and every later call names that execution and
 * the fencing token it was given (`assertCurrentWriter`). A worktree is unique
 * to its runtime room and acquired once, so the consumed machine's token,
 * which starts at 1 on every acquisition from `free`, is never reused for it.
 *
 * WHAT IT CHECKS AFTER THE CLONE. The head is the base commit; the repository's
 * own configuration names no remote, credential, URL rewrite or include; its
 * object format is SHA-1; its base tree holds no submodule (gitlink); and the
 * files on disk are exactly the base tree, by the Gateway's own blob hashing.
 * That last check also proves the hashing the inspection relies on: a
 * repository whose attributes or filters change file bytes at checkout fails
 * it, and no worktree is handed out.
 *
 * INSPECTION, AND WHY IT RUNS NO PORCELAIN. Once the Builder runs (step 4), the
 * worktree, `.git` included, is the Builder's to write. A hook, an fsmonitor
 * command, a filter or a pager there would run as the Gateway's user if the
 * Gateway ran a command that honours it. So `inspect` changes nothing and runs
 * only plumbing that reads objects (`rev-parse`, `merge-base`, `diff-tree`),
 * with `--git-dir` named outright (a `.git` file pointing elsewhere is refused),
 * hooks pointed at `/dev/null`, fsmonitor off, no external diff or textconv, no
 * pager, and every transport forbidden (`protocol.allow=never`, so no lazy fetch
 * can reach a network). The files on disk are compared with the base tree by
 * reading them directly: `lstat`, never `stat`, and a symbolic link is hashed as
 * its target text, never followed.
 *
 * A change anywhere outside the scope, committed or not, or a head that does
 * not descend from the base, stops the build: the worktree refuses every later
 * write and inspection. So does a refused write (executor ruling B4: "A write
 * outside the approved plan's canonical scope paths never runs; it stops the
 * build"), and so does an inspection that cannot finish, since a check that did
 * not run is not a pass. Reporting the stop to the Founder through T6 is step
 * 3; running the Builder in the worktree is step 4.
 *
 * IN MEMORY, as the room worker is. A daemon restart loses what it holds; a
 * worktree directory left on disk then makes `prepare` refuse that runtime room
 * (`worktree_exists`) rather than reuse or replace it. Reconciling an
 * interrupted build is later work.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isCanonicalUuid, isValidLifecycleRoomId, isValidRuntimeRoomId } from '../../gateway-protocol/src/index.js';
import {
  assertCurrentWriter,
  transitionOwnership,
  type OwnershipState,
} from '../../madbridge-consumed/src/broker/ownership-machine.js';
import { childEnvironment, removeCheckout } from './agy-planner-executor.js';
import { checkWrite as checkScopedWrite, inScope, isApprovedScope, type BuildScope } from './build-scope.js';

/** The local branch every worktree is made on. It exists only in the worktree; nothing pushes it. */
export const RUN_BRANCH = 'buildroom-run';
/** The worktree directory's mode: the Gateway's user only, until the act on the PC grants the builder user its share. */
export const WORKTREE_MODE = 0o700;

const DEFAULT_GIT = '/usr/bin/git';
const GIT_TIMEOUT_MS = 300_000;
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;
const FULL_SHA = /^[0-9a-f]{40}$/;

export interface BuildWorktreeConfig {
  /** Absolute. Each worktree is made directly under it, named by its runtime room. */
  readonly worktreeParent: string;
  /** The Gateway's own directory: no worktree is made in or above it, and none from it. */
  readonly gatewayDirectory: string;
  /** The checkout the Gateway runs from (executor ruling D2): likewise. */
  readonly gatewayCheckout: string;
  /** The one repository the Builder may modify (executor ruling D1), as `owner/name`. */
  readonly targetRepository: string;
}

export interface BuildWorktreeDeps {
  /** Whether the Gateway holds `runtimeRoomId` bound to `lifecycleRoomId`. No default: an unwired manager refuses nothing silently. */
  readonly isBound: (lifecycleRoomId: string, runtimeRoomId: string) => boolean;
  /** The URL the fresh clone fetches from. Default: the repository's anonymous HTTPS URL on GitHub. */
  readonly sourceUrl?: (repository: string) => string;
  /** The git binary. Default `/usr/bin/git`, as the Planner's checkout uses. */
  readonly gitPath?: string;
}

export interface WorktreeRequest {
  readonly lifecycleRoomId: string;
  readonly runtimeRoomId: string;
  /** The run's execution identity, a canonical UUID: the one writer of the worktree. */
  readonly executionId: string;
  readonly scope: BuildScope;
}

/** What `prepare` hands the run. Every later call presents it. */
export interface WorktreeHandle {
  readonly lifecycleRoomId: string;
  readonly runtimeRoomId: string;
  readonly executionId: string;
  readonly fencingToken: number;
  readonly directory: string;
  readonly baseSha: string;
  readonly planHash: string;
}

export type WorktreeRefusal =
  | 'request_invalid'
  | 'scope_not_approved'
  | 'repository_not_target'
  | 'room_not_bound'
  | 'worktree_held'
  | 'worktree_exists'
  | 'worktree_busy'
  | 'location_protected'
  | 'source_refused'
  | 'clone_failed'
  | 'checkout_mismatch'
  | 'unsupported_tree'
  | 'left_behind'
  | 'not_writer'
  | 'build_stopped'
  | 'path_outside_scope'
  | 'path_in_git_metadata'
  | 'scope_violation'
  | 'history_rewritten'
  | 'metadata_replaced'
  | 'inspection_failed';

export type WorktreeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: WorktreeRefusal; readonly detail: string; readonly paths?: readonly string[] };

/** What an inspection that finds nothing outside the scope reports. */
export interface WorktreeInspection {
  /** The worktree's head commit. */
  readonly head: string;
  /** Every path that differs from the base, committed or on disk, sorted; each is in scope. */
  readonly changed: readonly string[];
}

interface TreeEntry {
  readonly mode: string;
  readonly oid: string;
}

interface HeldWorktree {
  readonly lifecycleRoomId: string;
  readonly runtimeRoomId: string;
  readonly executionId: string;
  readonly directory: string;
  readonly scope: BuildScope;
  /** The base tree, path (as raw bytes, latin1-decoded) -> mode and blob id, read before the Builder could touch anything. */
  readonly base: ReadonlyMap<string, TreeEntry>;
  ownership: OwnershipState;
  /** Why the build stopped, or `null` while it may go on. */
  stopped: string | null;
  busy: boolean;
}

function refuse<T>(refusal: WorktreeRefusal, detail: string, paths?: readonly string[]): WorktreeResult<T> {
  return paths === undefined ? { ok: false, refusal, detail } : { ok: false, refusal, detail, paths };
}

export class BuildWorktreeManager {
  private readonly held = new Map<string, HeldWorktree>();
  /** Runtime rooms whose `prepare` is running: reserved before its first await. */
  private readonly preparing = new Set<string>();
  private readonly gitPath: string;
  private readonly sourceUrl: (repository: string) => string;

  constructor(
    private readonly config: BuildWorktreeConfig,
    private readonly deps: BuildWorktreeDeps,
  ) {
    for (const [name, value] of Object.entries({
      worktreeParent: config.worktreeParent,
      gatewayDirectory: config.gatewayDirectory,
      gatewayCheckout: config.gatewayCheckout,
    })) {
      if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
    }
    if (typeof config.targetRepository !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(config.targetRepository)) {
      throw new Error('targetRepository must be owner/name');
    }
    if (typeof deps.isBound !== 'function') throw new Error('isBound is required');
    this.gitPath = deps.gitPath ?? DEFAULT_GIT;
    if (!isAbsolute(this.gitPath)) throw new Error('gitPath must be an absolute path');
    this.sourceUrl = deps.sourceUrl ?? ((repository) => `https://github.com/${repository}.git`);
  }

  /** Make the worktree for a bound runtime room, or say why not. Nothing is left on disk after a refusal, or the refusal is `left_behind`. */
  async prepare(request: WorktreeRequest): Promise<WorktreeResult<WorktreeHandle>> {
    if (request === null || typeof request !== 'object') return refuse('request_invalid', 'no request');
    const { lifecycleRoomId, runtimeRoomId, executionId, scope } = request;
    if (!isValidLifecycleRoomId(lifecycleRoomId)) return refuse('request_invalid', 'the lifecycle room id is not a canonical UUID');
    if (!isValidRuntimeRoomId(runtimeRoomId)) return refuse('request_invalid', 'the runtime room id is not one the room runtime mints');
    if (typeof executionId !== 'string' || !isCanonicalUuid(executionId)) return refuse('request_invalid', 'the execution id is not a canonical UUID');
    if (!isApprovedScope(scope)) return refuse('scope_not_approved', 'the scope was not made from an approved plan');
    if (scope.repository !== this.config.targetRepository) {
      return refuse('repository_not_target', `${scope.repository} is not the repository the Builder may modify`);
    }
    let bound = false;
    try {
      bound = this.deps.isBound(lifecycleRoomId, runtimeRoomId) === true;
    } catch {
      bound = false;
    }
    if (!bound) return refuse('room_not_bound', `${runtimeRoomId} is not held bound to ${lifecycleRoomId}`);
    if (this.held.has(runtimeRoomId) || this.preparing.has(runtimeRoomId)) {
      return refuse('worktree_held', `${runtimeRoomId} already has a worktree`);
    }
    for (const worktree of this.held.values()) {
      if (worktree.executionId === executionId) return refuse('worktree_held', 'that execution already holds a worktree');
      if (worktree.lifecycleRoomId === lifecycleRoomId) return refuse('worktree_held', 'that lifecycle room already has a worktree');
    }
    this.preparing.add(runtimeRoomId);
    try {
      return await this.make(lifecycleRoomId, runtimeRoomId, executionId, scope);
    } finally {
      this.preparing.delete(runtimeRoomId);
    }
  }

  /**
   * Whether the Builder may write `path` in its worktree: the scope's answer by
   * the consumed path policy. A refused write stops the build (executor ruling B4).
   */
  checkWrite(handle: WorktreeHandle, path: string): WorktreeResult<string> {
    const found = this.writer(handle);
    if (!found.ok) return found;
    const worktree = found.value;
    if (worktree.stopped !== null) return refuse('build_stopped', worktree.stopped);
    const verdict = checkScopedWrite(worktree.scope, worktree.directory, path);
    if (verdict.ok) return { ok: true, value: verdict.value };
    const refusal: WorktreeRefusal = verdict.refusal === 'path_in_git_metadata' ? 'path_in_git_metadata' : 'path_outside_scope';
    worktree.stopped = `a write was refused (${refusal}): ${verdict.detail}`;
    return refuse(refusal, verdict.detail);
  }

  /**
   * Compare the worktree with its base, committed changes and files on disk
   * both, and stop the build at anything outside the scope. Changes nothing.
   */
  async inspect(handle: WorktreeHandle): Promise<WorktreeResult<WorktreeInspection>> {
    const found = this.writer(handle);
    if (!found.ok) return found;
    const worktree = found.value;
    if (worktree.stopped !== null) return refuse('build_stopped', worktree.stopped);
    if (worktree.busy) return refuse('worktree_busy', 'another call on this worktree is running');
    worktree.busy = true;
    try {
      const outcome = await this.compare(worktree);
      if (!outcome.ok) worktree.stopped = `${outcome.refusal}: ${outcome.detail}`;
      return outcome;
    } catch (error) {
      worktree.stopped = `inspection_failed: ${describe(error)}`;
      return refuse('inspection_failed', describe(error));
    } finally {
      worktree.busy = false;
    }
  }

  /** Remove the worktree and release it. Only its writer may; a worktree that cannot be removed stays held and stopped. */
  async remove(handle: WorktreeHandle): Promise<WorktreeResult<null>> {
    const found = this.writer(handle);
    if (!found.ok) return found;
    const worktree = found.value;
    if (worktree.busy) return refuse('worktree_busy', 'another call on this worktree is running');
    worktree.busy = true;
    try {
      try {
        await removeCheckout(worktree.directory);
      } catch (error) {
        worktree.stopped = `left_behind: ${describe(error)}`;
        return refuse('left_behind', describe(error));
      }
      const owned = worktree.ownership;
      if (owned.kind !== 'owned') return refuse('not_writer', 'the worktree is not owned');
      worktree.ownership = transitionOwnership(owned, { type: 'release', executionId: handle.executionId, fencingToken: handle.fencingToken });
      this.held.delete(worktree.runtimeRoomId);
      return { ok: true, value: null };
    } finally {
      worktree.busy = false;
    }
  }

  /** Whether the build in `runtimeRoomId`'s worktree has stopped, and why; `null` when it has not or there is none. */
  stoppedReason(runtimeRoomId: string): string | null {
    return this.held.get(runtimeRoomId)?.stopped ?? null;
  }

  private writer(handle: WorktreeHandle): WorktreeResult<HeldWorktree> {
    if (handle === null || typeof handle !== 'object') return refuse('not_writer', 'no handle');
    const worktree = this.held.get(handle.runtimeRoomId);
    if (worktree === undefined) return refuse('not_writer', 'no worktree is held for that runtime room');
    try {
      assertCurrentWriter(worktree.ownership, handle.executionId, handle.runtimeRoomId, handle.fencingToken);
    } catch (error) {
      return refuse('not_writer', describe(error));
    }
    if (handle.directory !== worktree.directory) return refuse('not_writer', 'the handle names another directory');
    return { ok: true, value: worktree };
  }

  private async make(
    lifecycleRoomId: string,
    runtimeRoomId: string,
    executionId: string,
    scope: BuildScope,
  ): Promise<WorktreeResult<WorktreeHandle>> {
    let parent: string;
    try {
      parent = await realpath(this.config.worktreeParent);
      if (!(await lstat(parent)).isDirectory()) return refuse('location_protected', 'the worktree parent is not a directory');
    } catch (error) {
      return refuse('location_protected', `the worktree parent cannot be resolved: ${describe(error)}`);
    }
    const protectedRoots = await Promise.all([this.config.gatewayDirectory, this.config.gatewayCheckout].map(realOrResolved));
    for (const root of protectedRoots) {
      if (overlaps(parent, root)) return refuse('location_protected', `the worktree parent ${parent} overlaps ${root}`);
    }

    let source: string;
    try {
      source = this.sourceUrl(scope.repository);
    } catch (error) {
      return refuse('source_refused', describe(error));
    }
    const sourceCheck = await checkSource(source, protectedRoots);
    if (sourceCheck !== null) return refuse('source_refused', sourceCheck);

    const directory = join(parent, runtimeRoomId);
    try {
      await mkdir(directory, { mode: WORKTREE_MODE });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return refuse('worktree_exists', `${directory} already exists; it is not reused or replaced`);
      return refuse('clone_failed', `the worktree directory cannot be made: ${describe(error)}`);
    }

    const made = await this.clone(directory, source, scope.baseSha).catch(
      (error: unknown): WorktreeResult<ReadonlyMap<string, TreeEntry>> => refuse('clone_failed', describe(error)),
    );
    if (!made.ok) {
      try {
        await removeCheckout(directory);
      } catch (error) {
        return refuse('left_behind', `${made.detail}; and ${directory} could not be removed: ${describe(error)}`);
      }
      return made;
    }

    const ownership = transitionOwnership(
      { kind: 'free' },
      {
        type: 'acquire',
        executionId,
        worktreeId: runtimeRoomId,
        repositoryFingerprint: { kind: 'commit', sha256: worktreeFingerprint(scope.repository, scope.baseSha), git_sha: scope.baseSha },
      },
    );
    if (ownership.kind !== 'owned') return refuse('clone_failed', 'the worktree could not be acquired');
    this.held.set(runtimeRoomId, {
      lifecycleRoomId,
      runtimeRoomId,
      executionId,
      directory,
      scope,
      base: made.value,
      ownership,
      stopped: null,
      busy: false,
    });
    return {
      ok: true,
      value: Object.freeze({
        lifecycleRoomId,
        runtimeRoomId,
        executionId,
        fencingToken: ownership.fencingToken,
        directory,
        baseSha: scope.baseSha,
        planHash: scope.planHash,
      }),
    };
  }

  /** The fresh clone and every check on it. Answers the base tree on success. */
  private async clone(directory: string, source: string, baseSha: string): Promise<WorktreeResult<ReadonlyMap<string, TreeEntry>>> {
    const steps: readonly (readonly string[])[] = [
      ['-c', `init.defaultBranch=${RUN_BRANCH}`, 'init', '--quiet'],
      ['-c', 'credential.helper=', 'fetch', '--quiet', '--depth', '1', '--no-tags', '--no-recurse-submodules', source, baseSha],
      ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '-B', RUN_BRANCH, baseSha],
    ];
    for (const step of steps) {
      const { code } = await this.git(step, directory);
      if (code !== 0) return refuse('clone_failed', `git ${step.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? '?'} exited ${String(code)}`);
    }
    const head = await this.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], directory);
    if (head.code !== 0 || head.stdout.toString('utf8').trim() !== baseSha) return refuse('clone_failed', 'the head is not the base commit');
    const format = await this.git(['rev-parse', '--show-object-format'], directory);
    if (format.code !== 0 || format.stdout.toString('utf8').trim() !== 'sha1') return refuse('unsupported_tree', 'the repository is not SHA-1');
    const settings = await this.git(['config', '--local', '--name-only', '--list'], directory);
    if (settings.code !== 0) return refuse('clone_failed', 'the repository configuration cannot be read');
    const forbidden = settings.stdout
      .toString('utf8')
      .split('\n')
      .filter((name) => /^(remote|credential|url|include|includeif)\./i.test(name));
    if (forbidden.length > 0) return refuse('clone_failed', `the repository configuration names ${forbidden.join(', ')}`);

    const listing = await this.git(['ls-tree', '-r', '-z', '--full-tree', baseSha], directory);
    if (listing.code !== 0) return refuse('clone_failed', 'the base tree cannot be listed');
    const base = new Map<string, TreeEntry>();
    for (const record of listing.stdout.toString('latin1').split('\0')) {
      if (record === '') continue;
      const match = /^([0-7]{6}) (blob|commit|tree) ([0-9a-f]{40})\t(.+)$/s.exec(record);
      if (match === null) return refuse('clone_failed', 'the base tree listing is not readable');
      const [, mode, type, oid, path] = match as unknown as [string, string, string, string, string];
      if (type !== 'blob') return refuse('unsupported_tree', `the base tree holds a ${type} at ${utf8Path(path)}`);
      base.set(path, { mode, oid });
    }
    const disk = await readWorktree(directory);
    const differing = changedPaths(base, disk);
    if (differing.length > 0) {
      return refuse('checkout_mismatch', 'the files on disk are not the base tree byte for byte', differing.map(utf8Path));
    }
    return { ok: true, value: base };
  }

  /** The inspection proper. Throws only when a read cannot be made; the caller stops the build then too. */
  private async compare(worktree: HeldWorktree): Promise<WorktreeResult<WorktreeInspection>> {
    const metadata = await lstat(join(worktree.directory, '.git')).catch(() => null);
    if (metadata === null || !metadata.isDirectory()) return refuse('metadata_replaced', '.git is not the directory the clone made');
    const read = (args: readonly string[]) => this.git([...readOnlyOptions(worktree.directory), ...args], worktree.directory);

    const head = await read(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const headSha = head.stdout.toString('utf8').trim();
    if (head.code !== 0 || !FULL_SHA.test(headSha)) return refuse('inspection_failed', 'the head cannot be resolved');
    const ancestry = await read(['merge-base', '--is-ancestor', worktree.scope.baseSha, headSha]);
    if (ancestry.code === 1) return refuse('history_rewritten', `${headSha} does not descend from the base ${worktree.scope.baseSha}`);
    if (ancestry.code !== 0) return refuse('inspection_failed', `git merge-base exited ${String(ancestry.code)}`);
    const committed = await read([
      'diff-tree', '-r', '-z', '--no-renames', '--name-only', '--no-ext-diff', '--no-textconv', worktree.scope.baseSha, headSha,
    ]);
    if (committed.code !== 0) return refuse('inspection_failed', `git diff-tree exited ${String(committed.code)}`);

    const changed = new Set<string>(committed.stdout.toString('latin1').split('\0').filter((path) => path !== ''));
    for (const path of changedPaths(worktree.base, await readWorktree(worktree.directory))) changed.add(path);
    const sorted = [...changed].map(utf8Path).sort();
    const outside = sorted.filter((path) => !inScope(worktree.scope, path));
    if (outside.length > 0) return refuse('scope_violation', `${String(outside.length)} changed path(s) lie outside the scope`, outside);
    return { ok: true, value: Object.freeze({ head: headSha, changed: Object.freeze(sorted) }) };
  }

  private git(args: readonly string[], cwd: string): Promise<{ code: number; stdout: Buffer }> {
    return new Promise((resolvePromise, reject) => {
      execFile(
        this.gitPath,
        [...args],
        { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT, encoding: 'buffer', env: { ...childEnvironment(), GIT_PAGER: 'cat' } },
        (error, stdout) => {
          if (error === null) return resolvePromise({ code: 0, stdout });
          const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          if (typeof code === 'number') return resolvePromise({ code, stdout });
          reject(error);
        },
      );
    });
  }
}

/**
 * The options every read in a worktree the Builder may have written runs with:
 * the metadata named outright, hooks and fsmonitor off, no pager, and no
 * transport of any kind. `safe.directory` names this worktree alone, so git
 * reads it even once the builder user owns its files.
 */
export function readOnlyOptions(directory: string): readonly string[] {
  return [
    '--no-pager',
    `--git-dir=${join(directory, '.git')}`,
    `--work-tree=${directory}`,
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', 'protocol.allow=never',
    '-c', `safe.directory=${directory}`,
  ];
}

/** The fingerprint the ownership machine binds: SHA-256 over the repository and the base commit. */
export function worktreeFingerprint(repository: string, baseSha: string): string {
  return createHash('sha256').update(`${repository}\n${baseSha}\n`, 'utf8').digest('hex');
}

/** The git blob id of `content`. */
export function blobId(content: Buffer): string {
  return createHash('sha1').update(`blob ${String(content.length)}\0`, 'latin1').update(content).digest('hex');
}

/** What is on disk at a path: a blob git could record, or something it could not. */
type DiskEntry = TreeEntry | 'special';

/**
 * Every file, symbolic link and other non-directory entry under `root`, keyed by
 * its repository-relative path as raw bytes (latin1-decoded, so no name is
 * lost or merged), the top-level `.git` left out. Paths reach the file system
 * as bytes too. `lstat` throughout: a link is recorded as its target text and
 * never followed. Every entry counts, whether git would ignore it or not:
 * git's ignore rules live in files the Builder can write, so the Gateway does
 * not consult them.
 */
async function readWorktree(root: string): Promise<Map<string, DiskEntry>> {
  const found = new Map<string, DiskEntry>();
  const separator = Buffer.from('/', 'latin1');
  const visit = async (directory: Buffer, prefix: string): Promise<void> => {
    for (const raw of await readdir(directory, { encoding: 'buffer' })) {
      const name = raw.toString('latin1');
      if (prefix === '' && name === '.git') continue;
      const path = prefix === '' ? name : `${prefix}/${name}`;
      const absolute = Buffer.concat([directory, separator, raw]);
      const info = await lstat(absolute);
      if (info.isDirectory()) {
        await visit(absolute, path);
      } else if (info.isFile()) {
        found.set(path, { mode: (info.mode & 0o100) !== 0 ? '100755' : '100644', oid: blobId(await readFile(absolute)) });
      } else if (info.isSymbolicLink()) {
        found.set(path, { mode: '120000', oid: blobId(await readlink(absolute, { encoding: 'buffer' })) });
      } else {
        found.set(path, 'special');
      }
    }
  };
  await visit(Buffer.from(root, 'utf8'), '');
  return found;
}

/** Every path where the disk differs from the tree: added, removed, changed in content or mode, or not a blob at all. */
function changedPaths(base: ReadonlyMap<string, TreeEntry>, disk: ReadonlyMap<string, DiskEntry>): string[] {
  const changed: string[] = [];
  for (const [path, entry] of base) {
    const now = disk.get(path);
    if (now === undefined || now === 'special' || now.mode !== entry.mode || now.oid !== entry.oid) changed.push(path);
  }
  for (const path of disk.keys()) if (!base.has(path)) changed.push(path);
  return changed;
}

/** A raw path as UTF-8 text; a path that is not valid UTF-8 keeps its bytes visible and can match no scope path. */
function utf8Path(raw: string): string {
  const bytes = Buffer.from(raw, 'latin1');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return `\u0000invalid-utf8:${bytes.toString('hex')}`;
  }
}

/** Whether one real path is the other or lies inside it, either way round. */
function overlaps(a: string, b: string): boolean {
  return inside(a, b) || inside(b, a);
}

function inside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function realOrResolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Why a fetch URL is refused, or `null`: HTTPS to github.com or a local `file:`
 * path only, with no user name, password, query or fragment, and no local path
 * in or above a protected root.
 */
async function checkSource(source: string, protectedRoots: readonly string[]): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return 'the source is not a URL';
  }
  if (url.username !== '' || url.password !== '') return 'the source URL carries a user name or password';
  if (url.search !== '' || url.hash !== '') return 'the source URL carries a query or fragment';
  if (url.protocol === 'https:') return url.hostname === 'github.com' ? null : `the source host ${url.hostname} is not github.com`;
  if (url.protocol !== 'file:' || url.host !== '') return `the source protocol ${url.protocol} is not https: or a local file:`;
  const local = await realOrResolved(decodeURIComponent(url.pathname));
  for (const root of protectedRoots) {
    if (overlaps(local, root)) return `the source ${local} overlaps ${root}`;
  }
  return null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
