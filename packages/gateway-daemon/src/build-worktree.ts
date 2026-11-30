/**
 * The Builder's worktree manager (Phase 5 build step 2;
 * FOUNDER-ACT-20261129-BR-PHASE5-STEP2 A4 and B2; executor ruling C3, D1 and
 * D2; DEC-20260827-01 section 3.1).
 *
 * WHAT IT MAKES. For a runtime room the Gateway holds bound to a lifecycle
 * room, two directories side by side under the worktree parent:
 *
 *   - `<runtimeRoomId>`, the worktree: the target repository's files at the
 *     approved plan's base commit, and nothing else. It holds no `.git`, so the
 *     Builder works on plain files and holds no repository data at all: no
 *     configuration, reference, object, hook or history for it to write, and
 *     nothing in it that git would read as a repository;
 *   - `<runtimeRoomId>.git`, the repository: a fresh clone, made by `git init
 *     --bare` and a shallow fetch of the base commit by URL, as the Planner's
 *     checkout is made, so it has no remote and no credential, and nothing can
 *     be pushed from it (executor ruling C3; D2: nothing is pushed in Phase 5).
 *     It is the Gateway's alone. The worktree's files are checked out from it
 *     with the work tree named outright. A runtime room id is `room-<uuid>`,
 *     so no worktree is ever named like another room's repository.
 *
 * git runs only while the worktree is made, before the Builder could touch
 * anything, with none of the Gateway user's configuration (`childEnvironment`,
 * with its `credential.helper=` and isolated `HOME`). The inspection runs no
 * git at all.
 *
 * WHERE IT REFUSES TO MAKE ONE. Only a scope `approvedScope` made (so only from
 * a plan whose hash is the one T5 bound), only for the one repository of the
 * executor ruling's D1, only for a runtime room `isBound` answers for, only
 * one per runtime room, per execution and per lifecycle room (all three are
 * reserved before the first await, so two calls at once cannot both claim
 * one), never for an execution that has held a worktree before, never where
 * either directory already exists, and never in, above or from the Gateway's
 * own directory or the checkout the Gateway runs from (D2): the parent is
 * compared by real path with both, and a `file:` source is held to the same
 * rule. A fetch URL carrying a user name or a password is refused.
 *
 * ONE WRITER. Each worktree is held under the ownership machine of section 3.1
 * (`transitionOwnership`, consumed at MadBridge pin 7d37a61): `prepare` acquires
 * it for the run's execution id under a worktree identity of its own, a random
 * UUID new at every `prepare`, and every later call names that execution, that
 * identity and the fencing token it was given (`assertCurrentWriter`). The
 * consumed machine starts its token at 1 on every acquisition from `free`, so
 * the token alone cannot tell two worktrees in the same room apart; the
 * identity does, and an execution holds a worktree once, so a handle from an
 * earlier worktree names nothing in a later one.
 *
 * WHAT IT CHECKS WHEN IT MAKES ONE. The repository's head is the base commit;
 * its own configuration names no remote, credential, URL rewrite or include;
 * its object format is SHA-1; its base tree holds no submodule (gitlink); and
 * the files in the worktree are exactly the base tree, by the Gateway's own
 * blob hashing. That last check also proves the hashing the inspection relies
 * on: a repository whose attributes or filters change file bytes at checkout
 * fails it, and no worktree is handed out. The base tree is read once, here,
 * and kept in memory: every later comparison is against that copy.
 *
 * INSPECTION. Once the Builder runs (step 4), the worktree is the Builder's to
 * write, so the inspection trusts nothing in it and reads it as files only:
 *
 *   - It runs only while no Builder process can write (`writersStopped`, asked
 *     before the read and again after it). Asked while one can, it refuses and
 *     reads nothing; finding one could have written during the read, it stops
 *     the build, since that read proves nothing.
 *   - It compares every entry in the worktree with the base tree held in
 *     memory: a file or link added, removed or changed in content or mode, a
 *     directory the base does not hold (an empty one included), or anything
 *     git could not record. A `.git` anywhere, empty or not, is an entry like
 *     any other and lies in no scope, so a Builder that makes a repository of
 *     its own stops the build.
 *   - Nothing is followed: `lstat` throughout; a symbolic link is hashed as its
 *     target text; a file is opened with `O_NOFOLLOW` and `O_NONBLOCK` and must
 *     be the very file `lstat` saw (device and inode); a directory is listed in
 *     full and then must still be the same directory, at its own real path,
 *     before anything under it is read; the worktree directory must be the one
 *     `prepare` made. These guards catch a change made while the walk runs;
 *     they cannot catch a directory swapped out and back between two of its
 *     own system calls, which is why the walk runs only once `writersStopped`
 *     holds, and why it asks again after.
 *   - The walk has budgets, each counted as it goes (`INSPECTION_LIMITS`):
 *     entries, counted as each directory's names arrive, so no listing is held
 *     past the budget; the bytes of every path recorded; and the bytes read
 *     from files, charged before each file is read. Over any of them, the
 *     inspection stops the build.
 *
 * A change anywhere outside the scope, or a walk that cannot finish within its
 * budgets, stops the build: the worktree refuses every later write and
 * inspection. So does a refused write (executor ruling B4: "A write outside
 * the approved plan's canonical scope paths never runs; it stops the build"),
 * and so does an inspection that cannot finish, since a check that did not run
 * is not a pass. Reporting the stop to the Founder through T6 is step 3;
 * running the Builder in the worktree, and wiring `writersStopped` to it, is
 * step 4.
 *
 * REMOVAL runs, as the inspection does, only while no Builder process can
 * write (`writersStopped`); asked while one can, it refuses and changes
 * nothing. It deletes both directories and changes no permission it does not
 * have to: only when a deletion is refused does it give a directory the
 * Gateway's user owns its owner's read, write and search bits back, adding
 * nothing for the group or others, and it touches no directory another user
 * owns. That repair works through a descriptor, never a path: each directory
 * is opened without following a link, its type and owner are read from that
 * descriptor, and its mode is changed through it, so the directory checked is
 * the one changed. A directory it cannot open that way (a link, or one its
 * owner cannot read) is left as it is, and its removal then fails as
 * `left_behind`. Like the inspection's walk, it reaches each directory by its
 * path from the worktree's root, so it relies on `writersStopped` for the
 * directories above. Removing what the builder user owns, once the act on the
 * PC creates that user, is step 4's to provide; until then such a worktree is
 * `left_behind`, held and stopped.
 *
 * IN MEMORY, as the room worker is. A daemon restart loses what it holds; a
 * directory left on disk then makes `prepare` refuse that runtime room
 * (`worktree_exists`) rather than reuse or replace it. Reconciling an
 * interrupted build is later work.
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, opendir, readdir, readlink, realpath, rm, rmdir, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isCanonicalUuid, isValidLifecycleRoomId, isValidRuntimeRoomId } from '../../gateway-protocol/src/index.js';
import {
  assertCurrentWriter,
  transitionOwnership,
  type OwnershipState,
} from '../../madbridge-consumed/src/broker/ownership-machine.js';
import { childEnvironment } from './agy-planner-executor.js';
import { checkWrite as checkScopedWrite, inScope, isApprovedScope, type BuildScope } from './build-scope.js';

/** The local branch the repository is made on. It exists only in the Gateway's repository; nothing pushes it. */
export const RUN_BRANCH = 'buildroom-run';
/** The mode of both directories: the Gateway's user only, until the act on the PC grants the builder user its share of the worktree. */
export const WORKTREE_MODE = 0o700;
/** The suffix that names a worktree's repository beside it. */
export const REPOSITORY_SUFFIX = '.git';

const DEFAULT_GIT = '/usr/bin/git';
const GIT_TIMEOUT_MS = 300_000;
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;
const READ_CHUNK = 1024 * 1024;
const LISTING_BATCH = 256;

/** The budgets of one walk of the worktree, each counted as the walk goes. */
export interface InspectionLimits {
  /** Entries: files, links, directories and anything else, counted as each directory's names arrive. */
  readonly diskEntries: number;
  /** The bytes of every repository-relative path recorded, the directories' own included. */
  readonly pathBytes: number;
  /** The bytes read from files and link targets, charged before each is read. */
  readonly diskBytes: number;
}

export const INSPECTION_LIMITS: InspectionLimits = Object.freeze({
  diskEntries: 1_000_000,
  pathBytes: 128 * 1024 * 1024,
  diskBytes: 8 * 1024 * 1024 * 1024,
});

export interface BuildWorktreeConfig {
  /** Absolute. Each worktree, and its repository beside it, is made directly under it, named by its runtime room. */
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
  /**
   * Whether no Builder process can write in `runtimeRoomId`'s worktree now.
   * The inspection reads only while this holds, and asks again once it has
   * read. No default: step 4, which runs the Builder, wires it. Anything but
   * `true`, a throw included, is "a writer may be running".
   */
  readonly writersStopped: (runtimeRoomId: string) => boolean | Promise<boolean>;
  /** The URL the fresh clone fetches from. Default: the repository's anonymous HTTPS URL on GitHub. */
  readonly sourceUrl?: (repository: string) => string;
  /** The git binary. Default `/usr/bin/git`, as the Planner's checkout uses. */
  readonly gitPath?: string;
  /** Lower budgets than `INSPECTION_LIMITS`, for tests. A value can only lower a budget, never raise it. */
  readonly limits?: Partial<InspectionLimits>;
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
  /** This worktree's identity under the ownership machine, new at every `prepare`. */
  readonly worktreeId: string;
  readonly fencingToken: number;
  /** The worktree: the base's files and nothing else. */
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
  | 'execution_reused'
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
  | 'writers_active'
  | 'path_outside_scope'
  | 'path_in_git_metadata'
  | 'scope_violation'
  | 'inspection_failed';

export type WorktreeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: WorktreeRefusal; readonly detail: string; readonly paths?: readonly string[] };

/** What an inspection that finds nothing outside the scope reports. */
export interface WorktreeInspection {
  /** Every path in the worktree that differs from the base, sorted; each is in scope. */
  readonly changed: readonly string[];
}

interface TreeEntry {
  readonly mode: string;
  readonly oid: string;
}

/** A directory's device and inode: what makes it the same directory later. */
interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface HeldWorktree {
  readonly lifecycleRoomId: string;
  readonly runtimeRoomId: string;
  readonly executionId: string;
  readonly worktreeId: string;
  readonly directory: string;
  /** The Gateway's repository beside the worktree. */
  readonly repository: string;
  /** The worktree directory as `prepare` made it: a directory put in its place is not it. */
  readonly identity: Identity;
  readonly scope: BuildScope;
  /** The base tree, path (as raw bytes, latin1-decoded) -> mode and blob id, read before the Builder could touch anything. */
  readonly base: ReadonlyMap<string, TreeEntry>;
  /** Every directory the base tree implies, by the same keys. */
  readonly baseDirectories: ReadonlySet<string>;
  ownership: OwnershipState;
  /** Why the build stopped, or `null` while it may go on. */
  stopped: string | null;
  /** An inspection or a removal is running. */
  busy: boolean;
}

function refuse<T>(refusal: WorktreeRefusal, detail: string, paths?: readonly string[]): WorktreeResult<T> {
  return paths === undefined ? { ok: false, refusal, detail } : { ok: false, refusal, detail, paths };
}

export class BuildWorktreeManager {
  private readonly held = new Map<string, HeldWorktree>();
  /** What every running `prepare` has claimed, reserved before its first await. */
  private readonly preparing = { rooms: new Set<string>(), executions: new Set<string>(), lifecycles: new Set<string>() };
  /** Every execution that has held a worktree: none holds a second. */
  private readonly retired = new Set<string>();
  private readonly gitPath: string;
  private readonly sourceUrl: (repository: string) => string;
  private readonly limits: InspectionLimits;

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
    if (typeof deps.writersStopped !== 'function') throw new Error('writersStopped is required');
    this.gitPath = deps.gitPath ?? DEFAULT_GIT;
    if (!isAbsolute(this.gitPath)) throw new Error('gitPath must be an absolute path');
    this.sourceUrl = deps.sourceUrl ?? ((repository) => `https://github.com/${repository}.git`);
    const lower = (name: keyof InspectionLimits): number => {
      const given = deps.limits?.[name];
      if (given === undefined) return INSPECTION_LIMITS[name];
      if (!Number.isSafeInteger(given) || given < 1) throw new Error(`limits.${name} must be a positive integer`);
      return Math.min(given, INSPECTION_LIMITS[name]);
    };
    this.limits = Object.freeze({ diskEntries: lower('diskEntries'), pathBytes: lower('pathBytes'), diskBytes: lower('diskBytes') });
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

    // Everything from here to the reservation below runs before any await, so
    // a second call made meanwhile sees what this one claims.
    const { rooms, executions, lifecycles } = this.preparing;
    if (this.held.has(runtimeRoomId) || rooms.has(runtimeRoomId)) {
      return refuse('worktree_held', `${runtimeRoomId} already has a worktree`);
    }
    for (const worktree of this.held.values()) {
      if (worktree.executionId === executionId) return refuse('worktree_held', 'that execution already holds a worktree');
      if (worktree.lifecycleRoomId === lifecycleRoomId) return refuse('worktree_held', 'that lifecycle room already has a worktree');
    }
    if (executions.has(executionId)) return refuse('worktree_held', 'that execution is already being given a worktree');
    if (lifecycles.has(lifecycleRoomId)) return refuse('worktree_held', 'that lifecycle room is already being given a worktree');
    if (this.retired.has(executionId)) {
      return refuse('execution_reused', 'that execution has held a worktree before; an execution holds one worktree, once');
    }
    rooms.add(runtimeRoomId);
    executions.add(executionId);
    lifecycles.add(lifecycleRoomId);
    try {
      return await this.make(lifecycleRoomId, runtimeRoomId, executionId, scope);
    } finally {
      rooms.delete(runtimeRoomId);
      executions.delete(executionId);
      lifecycles.delete(lifecycleRoomId);
    }
  }

  /**
   * Whether the Builder may write `path` in its worktree: the scope's answer by
   * the consumed path policy. A refused write stops the build (executor ruling
   * B4). No write is allowed while the worktree is being inspected or removed.
   */
  checkWrite(handle: WorktreeHandle, path: string): WorktreeResult<string> {
    const found = this.writer(handle);
    if (!found.ok) return found;
    const worktree = found.value;
    if (worktree.stopped !== null) return refuse('build_stopped', worktree.stopped);
    if (worktree.busy) return refuse('worktree_busy', 'the worktree is being inspected or removed');
    const verdict = checkScopedWrite(worktree.scope, worktree.directory, path);
    if (verdict.ok) return { ok: true, value: verdict.value };
    const refusal: WorktreeRefusal = verdict.refusal === 'path_in_git_metadata' ? 'path_in_git_metadata' : 'path_outside_scope';
    worktree.stopped = `a write was refused (${refusal}): ${verdict.detail}`;
    return refuse(refusal, verdict.detail);
  }

  /**
   * Compare the worktree with its base and stop the build at anything outside
   * the scope. Changes nothing and runs no git. Runs only while
   * `writersStopped` holds for the runtime room.
   */
  async inspect(handle: WorktreeHandle): Promise<WorktreeResult<WorktreeInspection>> {
    const found = this.writer(handle);
    if (!found.ok) return found;
    const worktree = found.value;
    if (worktree.stopped !== null) return refuse('build_stopped', worktree.stopped);
    if (worktree.busy) return refuse('worktree_busy', 'another call on this worktree is running');
    worktree.busy = true;
    try {
      if (!(await this.quiet(worktree.runtimeRoomId))) {
        return refuse('writers_active', 'a Builder process may still write in the worktree; it is read only once none can');
      }
      const outcome = await this.compare(worktree);
      if (!(await this.quiet(worktree.runtimeRoomId))) {
        const detail = 'a Builder process could write in the worktree while it was read, so the read proves nothing';
        worktree.stopped = `inspection_failed: ${detail}`;
        return refuse('inspection_failed', detail);
      }
      if (!outcome.ok) worktree.stopped = `${outcome.refusal}: ${outcome.detail}`;
      return outcome;
    } catch (error) {
      worktree.stopped = `inspection_failed: ${describe(error)}`;
      return refuse('inspection_failed', describe(error));
    } finally {
      worktree.busy = false;
    }
  }

  /** Remove the worktree and its repository, and release it. Only its writer may; one that cannot be removed stays held and stopped. */
  async remove(handle: WorktreeHandle): Promise<WorktreeResult<null>> {
    const found = this.writer(handle);
    if (!found.ok) return found;
    const worktree = found.value;
    if (worktree.busy) return refuse('worktree_busy', 'another call on this worktree is running');
    worktree.busy = true;
    try {
      if (!(await this.quiet(worktree.runtimeRoomId))) {
        return refuse('writers_active', 'a Builder process may still write in the worktree; it is removed only once none can');
      }
      try {
        await removeTree(worktree.directory);
        await removeTree(worktree.repository);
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
      assertCurrentWriter(worktree.ownership, handle.executionId, handle.worktreeId, handle.fencingToken);
    } catch (error) {
      return refuse('not_writer', describe(error));
    }
    if (handle.directory !== worktree.directory) return refuse('not_writer', 'the handle names another directory');
    return { ok: true, value: worktree };
  }

  private async quiet(runtimeRoomId: string): Promise<boolean> {
    try {
      return (await this.deps.writersStopped(runtimeRoomId)) === true;
    } catch {
      return false;
    }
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
    let sourceCheck: string | null;
    try {
      sourceCheck = await checkSource(source, protectedRoots);
    } catch (error) {
      sourceCheck = `the source cannot be read: ${describe(error)}`;
    }
    if (sourceCheck !== null) return refuse('source_refused', sourceCheck);

    const directory = join(parent, runtimeRoomId);
    const repository = join(parent, `${runtimeRoomId}${REPOSITORY_SUFFIX}`);
    try {
      await mkdir(directory, { mode: WORKTREE_MODE });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return refuse('worktree_exists', `${directory} already exists; it is not reused or replaced`);
      return refuse('clone_failed', `the worktree directory cannot be made: ${describe(error)}`);
    }
    try {
      await mkdir(repository, { mode: WORKTREE_MODE });
    } catch (error) {
      const existed = (error as NodeJS.ErrnoException).code === 'EEXIST';
      try {
        await rmdir(directory);
      } catch (removal) {
        return refuse('left_behind', `${repository}: ${describe(error)}; and ${directory} could not be removed: ${describe(removal)}`);
      }
      if (existed) return refuse('worktree_exists', `${repository} already exists; it is not reused or replaced`);
      return refuse('clone_failed', `the repository directory cannot be made: ${describe(error)}`);
    }

    let identity: Identity = { dev: -1n, ino: -1n };
    const made = await (async (): Promise<WorktreeResult<ReadonlyMap<string, TreeEntry>>> => {
      const info = await lstat(directory, { bigint: true });
      identity = { dev: info.dev, ino: info.ino };
      return this.clone(directory, repository, source, scope.baseSha, identity);
    })().catch((error: unknown): WorktreeResult<ReadonlyMap<string, TreeEntry>> => refuse('clone_failed', describe(error)));
    if (!made.ok) {
      try {
        await removeTree(directory);
        await removeTree(repository);
      } catch (error) {
        return refuse('left_behind', `${made.detail}; and the worktree or its repository could not be removed: ${describe(error)}`);
      }
      return made;
    }

    const worktreeId = randomUUID();
    const ownership = transitionOwnership(
      { kind: 'free' },
      {
        type: 'acquire',
        executionId,
        worktreeId,
        repositoryFingerprint: { kind: 'commit', sha256: worktreeFingerprint(scope.repository, scope.baseSha), git_sha: scope.baseSha },
      },
    );
    if (ownership.kind !== 'owned') return refuse('clone_failed', 'the worktree could not be acquired');
    this.retired.add(executionId);
    this.held.set(runtimeRoomId, {
      lifecycleRoomId,
      runtimeRoomId,
      executionId,
      worktreeId,
      directory,
      repository,
      identity,
      scope,
      base: made.value,
      baseDirectories: directoriesOf(made.value),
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
        worktreeId,
        fencingToken: ownership.fencingToken,
        directory,
        baseSha: scope.baseSha,
        planHash: scope.planHash,
      }),
    };
  }

  /** The fresh clone into the Gateway's repository, the checkout into the worktree, and every check on them. Answers the base tree on success. */
  private async clone(
    directory: string,
    repository: string,
    source: string,
    baseSha: string,
    identity: Identity,
  ): Promise<WorktreeResult<ReadonlyMap<string, TreeEntry>>> {
    const gitDir = `--git-dir=${repository}`;
    const steps: readonly (readonly string[])[] = [
      ['-c', `init.defaultBranch=${RUN_BRANCH}`, 'init', '--quiet', '--bare', repository],
      [gitDir, '-c', 'credential.helper=', 'fetch', '--quiet', '--depth', '1', '--no-tags', '--no-recurse-submodules', source, baseSha],
      [gitDir, `--work-tree=${directory}`, '-c', 'core.bare=false', '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '-B', RUN_BRANCH, baseSha],
    ];
    for (const step of steps) {
      const { code } = await this.git(step, repository);
      if (code !== 0) return refuse('clone_failed', `git ${step.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? '?'} exited ${String(code)}`);
    }
    const head = await this.git([gitDir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], repository);
    if (head.code !== 0 || head.stdout.toString('utf8').trim() !== baseSha) return refuse('clone_failed', 'the head is not the base commit');
    // Defence in depth: fetching from a repository of another object format
    // into this SHA-1 one already fails, so no test reaches this refusal.
    const format = await this.git([gitDir, 'rev-parse', '--show-object-format'], repository);
    if (format.code !== 0 || format.stdout.toString('utf8').trim() !== 'sha1') return refuse('unsupported_tree', 'the repository is not SHA-1');
    const settings = await this.git([gitDir, 'config', '--local', '--name-only', '--list'], repository);
    if (settings.code !== 0) return refuse('clone_failed', 'the repository configuration cannot be read');
    const forbidden = settings.stdout
      .toString('utf8')
      .split('\n')
      .filter((name) => /^(remote|credential|url|include|includeif)\./i.test(name));
    if (forbidden.length > 0) return refuse('clone_failed', `the repository configuration names ${forbidden.join(', ')}`);

    const listing = await this.git([gitDir, 'ls-tree', '-r', '-z', '--full-tree', baseSha], repository);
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
    const disk = await readWorktree(directory, identity, this.limits);
    const differing = changedPaths(base, directoriesOf(base), disk);
    if (differing.length > 0) {
      return refuse('checkout_mismatch', 'the files in the worktree are not the base tree byte for byte', differing.map(utf8Path));
    }
    return { ok: true, value: base };
  }

  /** The inspection proper. Throws only when a read cannot be made; the caller stops the build then too. */
  private async compare(worktree: HeldWorktree): Promise<WorktreeResult<WorktreeInspection>> {
    const disk = await readWorktree(worktree.directory, worktree.identity, this.limits);
    const sorted = changedPaths(worktree.base, worktree.baseDirectories, disk).map(utf8Path).sort();
    const outside = sorted.filter((path) => !inScope(worktree.scope, path));
    if (outside.length > 0) return refuse('scope_violation', `${String(outside.length)} changed path(s) lie outside the scope`, outside);
    return { ok: true, value: Object.freeze({ changed: Object.freeze(sorted) }) };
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

/** The fingerprint the ownership machine binds: SHA-256 over the repository and the base commit. */
export function worktreeFingerprint(repository: string, baseSha: string): string {
  return createHash('sha256').update(`${repository}\n${baseSha}\n`, 'utf8').digest('hex');
}

/** The git blob id of `content`. */
export function blobId(content: Buffer): string {
  return createHash('sha1').update(`blob ${String(content.length)}\0`, 'latin1').update(content).digest('hex');
}

/** What is in the worktree at a path: a blob git could record, or something it could not. */
type DiskEntry = TreeEntry | 'special';

/** What one walk has spent of its budgets. */
class WalkBudget {
  private entries = 0;
  private pathBytes = 0;
  private bytes = 0;

  constructor(private readonly limits: InspectionLimits) {}

  /** One entry named, its repository-relative path `length` bytes long. */
  entry(length: number): void {
    this.entries += 1;
    this.pathBytes += length;
    if (this.entries > this.limits.diskEntries) throw new Error(`the worktree holds more than ${String(this.limits.diskEntries)} entries`);
    if (this.pathBytes > this.limits.pathBytes) throw new Error(`the worktree's paths take more than ${String(this.limits.pathBytes)} bytes`);
  }

  /** `count` bytes about to be read. */
  read(count: number): void {
    this.bytes += count;
    if (this.bytes > this.limits.diskBytes) throw new Error(`the worktree holds more than ${String(this.limits.diskBytes)} bytes`);
  }
}

/** What one walk found: every non-directory entry, and every directory below the root. */
interface WorktreeListing {
  readonly entries: ReadonlyMap<string, DiskEntry>;
  readonly directories: ReadonlySet<string>;
}

/**
 * Every file, symbolic link and other non-directory entry under `root`, keyed by
 * its repository-relative path as raw bytes (latin1-decoded, so no name is
 * lost or merged), and every directory below `root` by the same keys. Paths
 * reach the file system as bytes too. Every entry counts, a `.git` and
 * whatever git would ignore included: git's ignore rules live in files the
 * Builder can write, so the Gateway does not consult them.
 *
 * Nothing is followed: `lstat` throughout, a link is recorded as its target
 * text, a file is opened `O_NOFOLLOW | O_NONBLOCK` and must be the file `lstat`
 * saw, and a directory is listed in full, its names charged to the budget as
 * they arrive, and must then still be that directory, at its own real path,
 * before anything under it is read. `root` must be the directory `identity`
 * names. A change caught while reading, or a budget overrun, throws.
 */
async function readWorktree(root: string, identity: Identity, limits: InspectionLimits): Promise<WorktreeListing> {
  const found = new Map<string, DiskEntry>();
  const directories = new Set<string>();
  const budget = new WalkBudget(limits);
  const separator = Buffer.from('/', 'latin1');
  const visit = async (directory: Buffer, prefix: string, seen: BigIntStats): Promise<void> => {
    const names: Buffer[] = [];
    const listing = await opendir(directory, { encoding: 'buffer' as BufferEncoding, bufferSize: LISTING_BATCH });
    for await (const entry of listing) {
      const raw = entry.name as unknown as Buffer;
      budget.entry(prefix.length + (prefix === '' ? 0 : 1) + raw.length);
      names.push(raw);
    }
    const listed = await lstat(directory, { bigint: true });
    const real = await realpath(directory, { encoding: 'buffer' });
    if (!listed.isDirectory() || listed.dev !== seen.dev || listed.ino !== seen.ino || !real.equals(directory)) {
      throw new Error(`${prefix === '' ? 'the worktree' : utf8Path(prefix)} changed while it was read`);
    }
    for (const raw of names) {
      const name = raw.toString('latin1');
      const path = prefix === '' ? name : `${prefix}/${name}`;
      const absolute = Buffer.concat([directory, separator, raw]);
      const info = await lstat(absolute, { bigint: true });
      if (info.isDirectory()) {
        directories.add(path);
        await visit(absolute, path, info);
      } else if (info.isFile()) {
        budget.read(Number(info.size));
        found.set(path, await readFileEntry(absolute, info, path));
      } else if (info.isSymbolicLink()) {
        budget.read(Number(info.size));
        found.set(path, { mode: '120000', oid: blobId(await readlink(absolute, { encoding: 'buffer' })) });
      } else {
        found.set(path, 'special');
      }
    }
  };
  const top = Buffer.from(root, 'utf8');
  const info = await lstat(top, { bigint: true });
  if (!info.isDirectory() || info.dev !== identity.dev || info.ino !== identity.ino) {
    throw new Error('the worktree directory is not the one prepare made');
  }
  await visit(top, '', info);
  return { entries: found, directories };
}

/** A regular file's mode and blob id, read through a descriptor that is provably the file `lstat` saw, and no more bytes than it said. */
async function readFileEntry(absolute: Buffer, seen: BigIntStats, path: string): Promise<TreeEntry> {
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino || opened.size !== seen.size) {
      throw new Error(`${utf8Path(path)} changed while it was read`);
    }
    const size = Number(opened.size);
    const hash = createHash('sha1').update(`blob ${String(size)}\0`, 'latin1');
    const chunk = Buffer.allocUnsafe(READ_CHUNK);
    let total = 0;
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - total + 1), null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > size) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
    if (total !== size) throw new Error(`${utf8Path(path)} changed while it was read`);
    return { mode: (opened.mode & 0o100n) !== 0n ? '100755' : '100644', oid: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

/**
 * Every path where the worktree differs from the base tree: a file or link
 * added, removed, changed in content or mode, or not a blob at all; and a
 * directory the base does not hold. A base directory that is gone shows as its
 * files gone, since the base holds no empty directory.
 */
function changedPaths(base: ReadonlyMap<string, TreeEntry>, baseDirectories: ReadonlySet<string>, disk: WorktreeListing): string[] {
  const changed: string[] = [];
  for (const [path, entry] of base) {
    const now = disk.entries.get(path);
    if (now === undefined || now === 'special' || now.mode !== entry.mode || now.oid !== entry.oid) changed.push(path);
  }
  for (const path of disk.entries.keys()) if (!base.has(path)) changed.push(path);
  for (const path of disk.directories) if (!baseDirectories.has(path)) changed.push(path);
  return changed;
}

/** Every directory a tree's paths imply: each proper prefix of each path. */
function directoriesOf(base: ReadonlyMap<string, TreeEntry>): ReadonlySet<string> {
  const directories = new Set<string>();
  for (const path of base.keys()) {
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) directories.add(path.slice(0, at));
  }
  return directories;
}

/**
 * Remove a directory tree. When a deletion is refused, give each directory
 * under it that the Gateway's user owns and cannot fully use its owner's
 * read, write and search bits back, adding nothing for the group or others
 * and touching no directory another user owns, then try once more.
 */
async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw error;
  }
  await restoreOwnerAccess(path);
  await rm(path, { recursive: true, force: true });
}

/**
 * Give every directory under `path` (itself included) that the Gateway's user
 * owns the owner bits rwx it lacks, and nothing else. Each directory is opened
 * without following a link, and its type, owner and mode are read and changed
 * through that descriptor, so the directory checked is the directory changed.
 * One that cannot be opened so (a link, a file, or a directory its owner cannot
 * read) is left as it is.
 */
export async function restoreOwnerAccess(path: string): Promise<void> {
  const uid = process.getuid?.();
  const separator = Buffer.from('/', 'latin1');
  const visit = async (directory: Buffer): Promise<void> => {
    let handle: FileHandle;
    try {
      handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return;
    }
    try {
      const info = await handle.stat();
      if (!info.isDirectory()) return;
      if (uid !== undefined && info.uid === uid && (info.mode & 0o700) !== 0o700) await handle.chmod((info.mode & 0o7777) | 0o700);
    } finally {
      await handle.close();
    }
    let names: Buffer[];
    try {
      names = await readdir(directory, { encoding: 'buffer' });
    } catch {
      return;
    }
    for (const name of names) await visit(Buffer.concat([directory, separator, name]));
  };
  await visit(Buffer.from(path, 'utf8'));
}

/**
 * A raw path as UTF-8 text, a leading byte order mark kept as the character it
 * is; a path that is not valid UTF-8 keeps its bytes visible and can match no
 * scope path.
 */
function utf8Path(raw: string): string {
  const bytes = Buffer.from(raw, 'latin1');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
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
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return 'the source path is not valid percent-encoding';
  }
  const local = await realOrResolved(decoded);
  for (const root of protectedRoots) {
    if (overlaps(local, root)) return `the source ${local} overlaps ${root}`;
  }
  return null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
