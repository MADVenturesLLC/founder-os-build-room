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
 * one per runtime room, per execution and per lifecycle room (all three are
 * reserved before the first await, so two calls at once cannot both claim
 * one), never for an execution that has held a worktree before, never in a
 * directory that already exists, and never in, above or from the Gateway's own
 * directory or the checkout the Gateway runs from (D2): the parent is compared
 * by real path with both, and a `file:` source is held to the same rule. A
 * fetch URL carrying a user name or a password is refused.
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
 * WHAT IT CHECKS AFTER THE CLONE. The head is the base commit; the repository's
 * own configuration names no remote, credential, URL rewrite or include; its
 * object format is SHA-1; its base tree holds no submodule (gitlink); and the
 * files on disk are exactly the base tree, by the Gateway's own blob hashing.
 * That last check also proves the hashing the inspection relies on: a
 * repository whose attributes or filters change file bytes at checkout fails
 * it, and no worktree is handed out. The base tree is read once, here, before
 * the Builder could touch anything, and kept in memory: every later comparison
 * is against that copy.
 *
 * INSPECTION. Once the Builder runs (step 4), the worktree, `.git` included, is
 * the Builder's to write, so nothing the Gateway reads there is trusted for
 * what it claims:
 *
 *   - It runs only while no Builder process can write (`writersStopped`, asked
 *     before the read and again after it). Asked while one can, it refuses and
 *     reads nothing; finding one could have written during the read, it stops
 *     the build, since that read proves nothing.
 *   - git never reads the Builder's configuration or references. A setting
 *     there can override any `-c` default given per protocol, name a promisor
 *     remote whose lazy fetch runs a program, include another file, or expand
 *     a reference name, so the Gateway gives git none of it. It reads the two
 *     references itself, exactly: `HEAD` must be the file git writes for a
 *     checked-out `refs/heads/buildroom-run`, and that branch is read from its
 *     loose file or, failing that, from `packed-refs`, with no name expansion.
 *     Objects are read by one `cat-file --batch` child whose repository is a
 *     scratch one the Gateway makes in its own temporary directory (its own
 *     configuration, no remote, no references), pointed at the worktree's
 *     object store alone (`GIT_OBJECT_DIRECTORY`), with transport refused
 *     whatever any configuration says (`GIT_ALLOW_PROTOCOL` empty), lazy
 *     fetching off, replace references, grafts, the commit graph and the
 *     multi-pack index off, hooks pointed at `/dev/null`, and no pager. A
 *     `.git` that is not the directory the clone made (by device and inode), a
 *     `HEAD`, `config` or `packed-refs` that is not a file, `objects` or
 *     `refs` that is not a directory, and any `commondir`, alternates, grafts
 *     file or `reftable` directory is refused outright.
 *   - It checks every commit and tree it reads against its id by its own
 *     SHA-1 hashing, and walks history and trees itself: nothing comes from
 *     `diff-tree`, `merge-base` or `ls-tree`, so no replace reference, graft,
 *     commit graph, submodule setting, forged object or other metadata in the
 *     Builder's `.git` can change what is compared. An object that does not
 *     hash to its id is refused as `metadata_replaced`. Every walk has a
 *     budget counted as it goes, never only per object: commits named on the
 *     way to the base, objects read, tree entries path by path, and entries on
 *     disk (`INSPECTION_LIMITS`), so a few small objects that name each other
 *     many times over cannot exhaust the Gateway's memory.
 *   - `HEAD` must name the run branch, and the run branch's commit must
 *     descend from the base; its tree (an empty subtree included), and the
 *     files on disk, are each compared with the base tree held in memory.
 *   - The files on disk are read directly: `lstat`, never `stat`; a symbolic
 *     link is hashed as its target text and never followed; a file is opened
 *     with `O_NOFOLLOW` and `O_NONBLOCK` and must be the very file `lstat` saw
 *     (device and inode), so neither a link nor a FIFO swapped in reaches a
 *     read; a directory must still be the same directory, at its own real
 *     path, once it has been listed. These guards catch a change made while
 *     the walk runs; they cannot catch a directory swapped out and back
 *     between two of its own system calls, which is why the walk runs only
 *     once `writersStopped` holds, and why it asks again after.
 *
 * A change anywhere outside the scope, committed or not, a `HEAD` that does not
 * name the run branch, a run branch that does not descend from the base, a
 * submodule committed anywhere, or a walk over its budget stops the build: the worktree refuses every later write and
 * inspection. So does a refused write (executor ruling B4: "A write outside the
 * approved plan's canonical scope paths never runs; it stops the build"), and
 * so does an inspection that cannot finish, since a check that did not run is
 * not a pass. Reporting the stop to the Founder through T6 is step 3; running
 * the Builder in the worktree, and wiring `writersStopped` to it, is step 4.
 *
 * IN MEMORY, as the room worker is. A daemon restart loses what it holds; a
 * worktree directory left on disk then makes `prepare` refuse that runtime room
 * (`worktree_exists`) rather than reuse or replace it. Reconciling an
 * interrupted build is later work.
 */

import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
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
/** No commit or tree read in an inspection may be larger. */
const MAX_OBJECT_BYTES = 16 * 1024 * 1024;
/** No `HEAD` or loose reference file may be larger. */
const MAX_REF_FILE_BYTES = 4096;
/** No `packed-refs` may be larger. */
const MAX_PACKED_REFS_BYTES = 64 * 1024 * 1024;
const READ_CHUNK = 1024 * 1024;

/** The budgets of one inspection, each counted as the walk goes. */
export interface InspectionLimits {
  /** Commits and trees read, and distinct commits named on the way from the run branch to the base. */
  readonly objects: number;
  /** Tree entries, counted path by path: a subtree named twice counts twice. */
  readonly treeEntries: number;
  /** Entries on disk. */
  readonly diskEntries: number;
}

export const INSPECTION_LIMITS: InspectionLimits = Object.freeze({ objects: 200_000, treeEntries: 1_000_000, diskEntries: 1_000_000 });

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
  | 'head_detached'
  | 'history_rewritten'
  | 'metadata_replaced'
  | 'inspection_failed';

export type WorktreeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: WorktreeRefusal; readonly detail: string; readonly paths?: readonly string[] };

/** What an inspection that finds nothing outside the scope reports. */
export interface WorktreeInspection {
  /** The run branch's commit, which `HEAD` is too. */
  readonly head: string;
  /** Every path that differs from the base, committed or on disk, sorted; each is in scope. */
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
  /** The worktree directory as `prepare` made it: a directory put in its place is not it. */
  readonly identity: Identity;
  /** Its `.git` directory as the clone made it: likewise. */
  readonly metadataIdentity: Identity;
  readonly scope: BuildScope;
  /** The base tree, path (as raw bytes, latin1-decoded) -> mode and blob id, read before the Builder could touch anything. */
  readonly base: ReadonlyMap<string, TreeEntry>;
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
    this.limits = Object.freeze({ objects: lower('objects'), treeEntries: lower('treeEntries'), diskEntries: lower('diskEntries') });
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
   * Compare the worktree with its base, committed changes and files on disk
   * both, and stop the build at anything outside the scope. Changes nothing.
   * Runs only while `writersStopped` holds for the runtime room.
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
    const sourceCheck = await checkSource(source, protectedRoots);
    if (sourceCheck !== null) return refuse('source_refused', sourceCheck);

    const directory = join(parent, runtimeRoomId);
    let identity: Identity;
    try {
      await mkdir(directory, { mode: WORKTREE_MODE });
      const made = await lstat(directory, { bigint: true });
      identity = { dev: made.dev, ino: made.ino };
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
    let metadataIdentity: Identity;
    try {
      const metadata = await lstat(join(directory, '.git'), { bigint: true });
      if (!metadata.isDirectory()) throw new Error('.git is not a directory');
      metadataIdentity = { dev: metadata.dev, ino: metadata.ino };
    } catch (error) {
      try {
        await removeCheckout(directory);
      } catch (removal) {
        return refuse('left_behind', `${describe(error)}; and ${directory} could not be removed: ${describe(removal)}`);
      }
      return refuse('clone_failed', describe(error));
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
      identity,
      metadataIdentity,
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
        worktreeId,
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
    // Defence in depth: fetching from a repository of another object format
    // into this SHA-1 one already fails, so no test reaches this refusal.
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
    const disk = await readWorktree(directory, null, this.limits.diskEntries);
    const differing = changedPaths(base, disk);
    if (differing.length > 0) {
      return refuse('checkout_mismatch', 'the files on disk are not the base tree byte for byte', differing.map(utf8Path));
    }
    return { ok: true, value: base };
  }

  /** The inspection proper. Throws only when a read cannot be made; the caller stops the build then too. */
  private async compare(worktree: HeldWorktree): Promise<WorktreeResult<WorktreeInspection>> {
    const { directory } = worktree;
    const root = await lstatOrNull(directory);
    if (root === null || !root.isDirectory() || root.dev !== worktree.identity.dev || root.ino !== worktree.identity.ino) {
      return refuse('inspection_failed', 'the worktree directory is not the one prepare made');
    }
    const metadata = join(directory, '.git');
    const tampered = await metadataTampering(metadata, worktree.metadataIdentity);
    if (tampered !== null) return refuse('metadata_replaced', tampered);
    const branch = await readRunBranch(metadata);
    if (!branch.ok) return branch;
    const branchSha = branch.value;

    const committed = await this.readCommitted(join(metadata, 'objects'), branchSha, worktree.scope.baseSha);
    if (!committed.ok) return committed;

    const changed = new Set<string>(changedPaths(worktree.base, committed.value));
    for (const path of changedPaths(worktree.base, await readWorktree(directory, worktree.identity, this.limits.diskEntries))) changed.add(path);
    const sorted = [...changed].map(utf8Path).sort();
    const outside = sorted.filter((path) => !inScope(worktree.scope, path));
    if (outside.length > 0) return refuse('scope_violation', `${String(outside.length)} changed path(s) lie outside the scope`, outside);
    return { ok: true, value: Object.freeze({ head: branchSha, changed: Object.freeze(sorted) }) };
  }

  /**
   * Whether `head` descends from `base`, and its full tree, read from the
   * worktree's object store through a scratch repository of the Gateway's
   * own, so git reads none of the Builder's configuration or references. The
   * scratch repository is removed after.
   */
  private async readCommitted(objectDirectory: string, head: string, base: string): Promise<WorktreeResult<ReadonlyMap<string, DiskEntry>>> {
    const scratch = await mkdtemp(join(tmpdir(), 'buildroom-inspect-'));
    try {
      await writeScratchRepository(scratch);
      const store = new ObjectStore(
        this.gitPath,
        [...inspectionOptions(scratch), 'cat-file', '--batch'],
        scratch,
        inspectionEnvironment(objectDirectory),
        this.limits.objects,
      );
      try {
        if (!(await descendsFrom(store, head, base, this.limits.objects))) {
          return refuse('history_rewritten', `${head} does not descend from the base ${base}`);
        }
        return await commitTree(store, head, this.limits.treeEntries);
      } catch (error) {
        if (error instanceof ObjectMismatch) return refuse('metadata_replaced', error.message);
        throw error;
      } finally {
        store.close();
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  private git(args: readonly string[], cwd: string): Promise<{ code: number; stdout: Buffer }> {
    return new Promise((resolvePromise, reject) => {
      execFile(
        this.gitPath,
        [...args],
        { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT, encoding: 'buffer', env: gitEnvironment() },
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
 * The environment every git child gets: `childEnvironment` (no user or system
 * configuration, no credential prompt), no pager, and neither replace
 * references nor a graft file.
 */
function gitEnvironment(): Record<string, string> {
  return { ...childEnvironment(), GIT_PAGER: 'cat', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null' };
}

/**
 * The options the inspection's object reader runs with: the Gateway's own
 * scratch repository as the repository, so git reads no configuration and no
 * reference of the Builder's; hooks off; no replace references, commit graph
 * or multi-pack index; no pager; and no transport.
 */
export function inspectionOptions(scratchGitDir: string): readonly string[] {
  return [
    '--no-pager',
    '--no-replace-objects',
    `--git-dir=${scratchGitDir}`,
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.commitGraph=false',
    '-c', 'core.multiPackIndex=false',
    '-c', 'protocol.allow=never',
  ];
}

/**
 * The environment the inspection's object reader runs with: `gitEnvironment`,
 * the worktree's object store as the only object store, every transport
 * refused whatever any configuration says (an empty `GIT_ALLOW_PROTOCOL` allows
 * none and overrides `protocol.<name>.allow`), and no lazy fetch.
 */
export function inspectionEnvironment(objectDirectory: string): Record<string, string> {
  return { ...gitEnvironment(), GIT_OBJECT_DIRECTORY: objectDirectory, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' };
}

/** A bare repository of the Gateway's own, with no remote, reference or object: git needs one to read objects at all. */
async function writeScratchRepository(directory: string): Promise<void> {
  await mkdir(join(directory, 'refs'), { mode: 0o700 });
  await mkdir(join(directory, 'objects'), { mode: 0o700 });
  await writeFile(join(directory, 'HEAD'), 'ref: refs/heads/inspection\n', { mode: 0o600, flag: 'wx' });
  await writeFile(join(directory, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = true\n', { mode: 0o600, flag: 'wx' });
}

/**
 * The run branch's commit, read as git's files backend reads it but with no
 * name expansion: `HEAD` must be exactly the file git writes when the run
 * branch is checked out; the loose file `refs/heads/buildroom-run` (a regular
 * file holding a full object id) wins; failing that, the one line naming it in
 * `packed-refs`, every line of which must be one git writes. Anything else is
 * refused.
 */
async function readRunBranch(metadata: string): Promise<WorktreeResult<string>> {
  const refName = `refs/heads/${RUN_BRANCH}`;
  const head = await readSmallFile(join(metadata, 'HEAD'), MAX_REF_FILE_BYTES);
  if (head === null) return refuse('inspection_failed', '.git/HEAD does not exist');
  if (head.toString('latin1') !== `ref: ${refName}\n`) return refuse('head_detached', `HEAD does not name the run branch ${refName}`);

  const loosePath = join(metadata, 'refs', 'heads', RUN_BRANCH);
  const loose = await lstatOrNull(loosePath);
  if (loose !== null && !loose.isDirectory()) {
    if (!loose.isFile()) return refuse('metadata_replaced', `${refName} is not a regular file`);
    const text = (await readSmallFile(loosePath, MAX_REF_FILE_BYTES))?.toString('latin1') ?? '';
    const match = /^([0-9a-f]{40})\n$/.exec(text);
    if (match === null) return refuse('inspection_failed', `${refName} does not hold a full object id`);
    return { ok: true, value: match[1] as string };
  }

  const packed = await readSmallFile(join(metadata, 'packed-refs'), MAX_PACKED_REFS_BYTES);
  if (packed === null) return refuse('inspection_failed', `the run branch ${refName} does not exist`);
  const lines = packed.toString('latin1').split('\n');
  if (lines.pop() !== '') return refuse('inspection_failed', 'packed-refs does not end with a newline');
  let found: string | null = null;
  for (const [index, line] of lines.entries()) {
    if (index === 0 && line.startsWith('# pack-refs with:')) continue;
    if (/^\^[0-9a-f]{40}$/.test(line)) continue;
    const match = /^([0-9a-f]{40}) (refs\/[^\0\n]+)$/.exec(line);
    if (match === null) return refuse('inspection_failed', `packed-refs line ${String(index + 1)} is not one git writes`);
    if (match[2] !== refName) continue;
    if (found !== null) return refuse('inspection_failed', `packed-refs names ${refName} twice`);
    found = match[1] as string;
  }
  if (found === null) return refuse('inspection_failed', `the run branch ${refName} does not exist`);
  return { ok: true, value: found };
}

/**
 * A small regular file's bytes, read through a descriptor that is provably
 * the file `lstat` saw, or `null` when there is none. A link, a FIFO or any
 * other kind of file, or one over `max` bytes, throws.
 */
async function readSmallFile(path: string, max: number): Promise<Buffer | null> {
  const seen = await lstatOrNull(path);
  if (seen === null) return null;
  if (!seen.isFile()) throw new Error(`${path} is not a regular file`);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino) throw new Error(`${path} changed while it was read`);
    if (opened.size > BigInt(max)) throw new Error(`${path} is larger than ${String(max)} bytes`);
    const size = Number(opened.size);
    const content = Buffer.alloc(size);
    let total = 0;
    while (total < size) {
      const { bytesRead } = await file.read(content, total, size - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total !== size) throw new Error(`${path} changed while it was read`);
    return content;
  } finally {
    await file.close();
  }
}

/** The fingerprint the ownership machine binds: SHA-256 over the repository and the base commit. */
export function worktreeFingerprint(repository: string, baseSha: string): string {
  return createHash('sha256').update(`${repository}\n${baseSha}\n`, 'utf8').digest('hex');
}

type ObjectType = 'blob' | 'commit' | 'tree' | 'tag';

/** The git object id of `content` as an object of `type`. */
export function objectId(type: ObjectType, content: Buffer): string {
  return createHash('sha1').update(`${type} ${String(content.length)}\0`, 'latin1').update(content).digest('hex');
}

/** The git blob id of `content`. */
export function blobId(content: Buffer): string {
  return objectId('blob', content);
}

/**
 * Why the worktree's `.git` is not one the inspection reads, or `null`: not the
 * directory the clone made (by device and inode); a `HEAD`, `config` or
 * `packed-refs` that is not a regular file, or `objects` or `refs` that is not
 * a directory (a symbolic link is neither); any file that would make git read
 * objects, references or history from somewhere else; or a `reftable`
 * directory, whose references git would read in place of the files the
 * inspection reads.
 */
async function metadataTampering(metadata: string, identity: Identity): Promise<string | null> {
  const top = await lstatOrNull(metadata);
  if (top === null || !top.isDirectory() || top.dev !== identity.dev || top.ino !== identity.ino) {
    return '.git is not the directory the clone made';
  }
  const kinds: readonly (readonly [string, 'file' | 'directory'])[] = [
    ['HEAD', 'file'],
    ['config', 'file'],
    ['packed-refs', 'file'],
    ['objects', 'directory'],
    ['refs', 'directory'],
  ];
  for (const [name, kind] of kinds) {
    const info = await lstatOrNull(join(metadata, name));
    if (info !== null && !(kind === 'file' ? info.isFile() : info.isDirectory())) return `.git/${name} is not a ${kind}`;
  }
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'reftable']) {
    if ((await lstatOrNull(join(metadata, name))) !== null) return `.git/${name} exists; the inspection reads only the clone's own objects and history`;
  }
  return null;
}

async function lstatOrNull(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** An object that does not hash to the id it was read as. */
class ObjectMismatch extends Error {}

type ObjectRecord = { readonly type: string; readonly content: Buffer } | 'missing';

/**
 * Objects read from the worktree through one `git cat-file --batch` child, one
 * at a time, each checked against its id by the Gateway's own hashing. git is
 * trusted to deliver bytes, never to say what they are: whatever the Builder
 * put in `.git`, an object read here is the object its id names.
 */
class ObjectStore {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private chunks: Buffer[] = [];
  private length = 0;
  /** The record being read, once its header is: its type, and the bytes left to take (content and newline). */
  private record: { readonly type: string; readonly need: number } | null = null;
  private waiting: { readonly oid: string; readonly resolve: (record: ObjectRecord) => void; readonly reject: (error: Error) => void } | null = null;
  private failure: Error | null = null;
  private reads = 0;
  private readonly timer: NodeJS.Timeout;

  constructor(
    gitPath: string,
    args: readonly string[],
    cwd: string,
    env: Record<string, string>,
    private readonly maxReads: number,
  ) {
    this.child = spawn(gitPath, [...args], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.length += chunk.length;
      this.pump();
    });
    this.child.stdin.on('error', (error: Error) => {
      this.fail(error);
    });
    this.child.on('error', (error: Error) => {
      this.fail(error);
    });
    this.child.on('close', () => {
      this.fail(new Error('git cat-file ended'));
    });
    this.timer = setTimeout(() => {
      this.fail(new Error('git cat-file timed out'));
    }, GIT_TIMEOUT_MS);
    this.timer.unref();
  }

  /** The content of `oid`, which must hash to `oid` and be a `type`. */
  async object(oid: string, type: 'commit' | 'tree'): Promise<Buffer> {
    if (this.failure !== null) throw this.failure;
    if (this.waiting !== null) throw new Error('one object is read at a time');
    if (!FULL_SHA.test(oid)) throw new Error(`${oid} is not an object id`);
    this.reads += 1;
    if (this.reads > this.maxReads) throw new Error(`more than ${String(this.maxReads)} objects would be read`);
    const record = await new Promise<ObjectRecord>((resolvePromise, reject) => {
      this.waiting = { oid, resolve: resolvePromise, reject };
      this.child.stdin.write(`${oid}\n`);
      this.pump();
    });
    if (record === 'missing') throw new Error(`${oid} is not in the worktree's object store`);
    if (objectId(record.type as ObjectType, record.content) !== oid) {
      throw new ObjectMismatch(`the ${record.type} read as ${oid} does not hash to it`);
    }
    if (record.type !== type) throw new Error(`${oid} is a ${record.type}, not a ${type}`);
    return record.content;
  }

  close(): void {
    clearTimeout(this.timer);
    this.fail(new Error('the object store is closed'));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.child.kill('SIGKILL');
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(this.failure);
  }

  /** Take `count` bytes from what git has written. */
  private take(count: number): Buffer {
    const all = this.chunks.length === 1 ? (this.chunks[0] as Buffer) : Buffer.concat(this.chunks, this.length);
    const taken = Buffer.from(all.subarray(0, count));
    const rest = all.subarray(count);
    this.chunks = rest.length === 0 ? [] : [rest];
    this.length = rest.length;
    return taken;
  }

  private pump(): void {
    const waiting = this.waiting;
    if (waiting === null || this.failure !== null) return;
    if (this.record === null) {
      if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks, this.length)];
      const bytes = this.chunks[0] ?? Buffer.alloc(0);
      const end = bytes.indexOf(0x0a);
      if (end < 0) {
        if (bytes.length > 256) this.fail(new Error('git cat-file answered with no header'));
        return;
      }
      const header = bytes.subarray(0, end).toString('latin1');
      this.take(end + 1);
      if (header === `${waiting.oid} missing`) {
        this.waiting = null;
        waiting.resolve('missing');
        return;
      }
      const match = /^([0-9a-f]{40}) (blob|commit|tree|tag) ([0-9]{1,9})$/.exec(header);
      if (match === null || match[1] !== waiting.oid) {
        this.fail(new Error('git cat-file answered with an unreadable header'));
        return;
      }
      const size = Number(match[3]);
      if (size > MAX_OBJECT_BYTES) {
        this.fail(new Error(`${waiting.oid} is larger than ${String(MAX_OBJECT_BYTES)} bytes`));
        return;
      }
      this.record = { type: match[2] as string, need: size + 1 };
    }
    const { type, need } = this.record;
    if (this.length < need) return;
    const bytes = this.take(need);
    this.record = null;
    if (bytes[need - 1] !== 0x0a) {
      this.fail(new Error('git cat-file answered with an unterminated object'));
      return;
    }
    this.waiting = null;
    waiting.resolve({ type, content: bytes.subarray(0, need - 1) });
  }
}

interface ParsedCommit {
  readonly tree: string;
  readonly parents: readonly string[];
}

/** A commit's tree and parents, read as git reads them: the tree on the first line, the parents on the lines right after it. */
function parseCommit(content: Buffer): ParsedCommit {
  const text = content.toString('latin1');
  const end = text.indexOf('\n\n');
  const lines = (end < 0 ? text : text.slice(0, end)).split('\n');
  const tree = /^tree ([0-9a-f]{40})$/.exec(lines[0] ?? '');
  if (tree === null) throw new Error('a commit has no tree line');
  const parents: string[] = [];
  for (const line of lines.slice(1)) {
    const parent = /^parent ([0-9a-f]{40})$/.exec(line);
    if (parent === null) break;
    parents.push(parent[1] as string);
  }
  return { tree: tree[1] as string, parents };
}

/**
 * Whether `base` is `head` or an ancestor of it, by the parents read from
 * verified commits. Every commit reachable from `head` is read, except that
 * nothing is read past `base` (the shallow clone holds none of its parents); a
 * commit that cannot be read stops the inspection, and so does a history that
 * names more than `limit` distinct commits, counted as they are named, so a
 * commit that lists a great many parents cannot grow the queue unbounded.
 */
async function descendsFrom(store: ObjectStore, head: string, base: string, limit: number): Promise<boolean> {
  const seen = new Set<string>([head]);
  const queue: string[] = [head];
  let found = false;
  for (let next = 0; next < queue.length; next += 1) {
    const oid = queue[next] as string;
    if (oid === base) {
      found = true;
      continue;
    }
    for (const parent of parseCommit(await store.object(oid, 'commit')).parents) {
      if (seen.has(parent)) continue;
      if (seen.size >= limit) throw new Error(`the history from the run branch names more than ${String(limit)} commits`);
      seen.add(parent);
      queue.push(parent);
    }
  }
  return found;
}

/**
 * The full tree of a commit, path (raw bytes, latin1-decoded) -> canonical
 * mode and blob id, read from verified trees; an empty subtree is a path of
 * its own ('special'), since a pushed tree carries it. A submodule (gitlink), a
 * name git could not check out, or more than `limit` entries counted path by
 * path (a subtree named twice counts twice, and the count is checked before
 * anything is queued or kept) is `unsupported_tree`.
 */
async function commitTree(store: ObjectStore, commit: string, limit: number): Promise<WorktreeResult<ReadonlyMap<string, DiskEntry>>> {
  const found = new Map<string, DiskEntry>();
  const pending: [string, string][] = [[parseCommit(await store.object(commit, 'commit')).tree, '']];
  let counted = 0;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [oid, prefix] = next;
    const names = new Set<string>();
    const entries = parseTree(await store.object(oid, 'tree'));
    if (entries.length === 0 && prefix !== '') found.set(prefix, 'special');
    for (const entry of entries) {
      counted += 1;
      if (counted > limit) return refuse('unsupported_tree', `the head tree holds more than ${String(limit)} entries, counted path by path`);
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.name === '' || entry.name === '.' || entry.name === '..' || entry.name.includes('/') || names.has(entry.name)) {
        return refuse('unsupported_tree', `the head tree holds an entry git cannot check out under ${utf8Path(prefix === '' ? '.' : prefix)}`);
      }
      names.add(entry.name);
      if (entry.mode === '40000') pending.push([entry.oid, path]);
      else if (entry.mode === '160000') return refuse('unsupported_tree', `the head tree holds a submodule (gitlink) at ${utf8Path(path)}`);
      else found.set(path, { mode: entry.mode, oid: entry.oid });
    }
  }
  return { ok: true, value: found };
}

/** A tree object's entries, each mode canonical as git's `canon_mode` makes it. */
function parseTree(content: Buffer): { readonly mode: string; readonly name: string; readonly oid: string }[] {
  const entries: { mode: string; name: string; oid: string }[] = [];
  let at = 0;
  while (at < content.length) {
    const space = content.indexOf(0x20, at);
    const nul = space < 0 ? -1 : content.indexOf(0x00, space + 1);
    if (space < 0 || nul < 0 || nul + 21 > content.length) throw new Error('a tree is not readable');
    const raw = content.subarray(at, space).toString('latin1');
    if (!/^[0-7]{5,6}$/.test(raw)) throw new Error('a tree entry has no mode');
    entries.push({ mode: canonicalMode(Number.parseInt(raw, 8)), name: content.subarray(space + 1, nul).toString('latin1'), oid: content.subarray(nul + 1, nul + 21).toString('hex') });
    at = nul + 21;
  }
  return entries;
}

function canonicalMode(mode: number): string {
  switch (mode & 0o170000) {
    case 0o040000:
      return '40000';
    case 0o100000:
      return (mode & 0o100) !== 0 ? '100755' : '100644';
    case 0o120000:
      return '120000';
    case 0o160000:
      return '160000';
    default:
      throw new Error(`a tree entry has the mode ${mode.toString(8)}`);
  }
}

/** What is on disk at a path: a blob git could record, or something it could not. */
type DiskEntry = TreeEntry | 'special';

/**
 * Every file, symbolic link and other non-directory entry under `root`, keyed by
 * its repository-relative path as raw bytes (latin1-decoded, so no name is
 * lost or merged), the top-level `.git` left out. Paths reach the file system
 * as bytes too. Every entry counts, whether git would ignore it or not: git's
 * ignore rules live in files the Builder can write, so the Gateway does not
 * consult them.
 *
 * Nothing is followed: `lstat` throughout, a link is recorded as its target
 * text, a file is opened `O_NOFOLLOW | O_NONBLOCK` and must be the file `lstat`
 * saw, and a directory must still be that directory, at its own real path,
 * once listed. `root` must be the directory `identity` names, when one is
 * given. A change caught while reading, or more than `limit` entries, throws.
 */
async function readWorktree(root: string, identity: Identity | null, limit: number): Promise<Map<string, DiskEntry>> {
  const found = new Map<string, DiskEntry>();
  const separator = Buffer.from('/', 'latin1');
  let count = 0;
  const visit = async (directory: Buffer, prefix: string, seen: BigIntStats): Promise<void> => {
    const names = await readdir(directory, { encoding: 'buffer' });
    const listed = await lstat(directory, { bigint: true });
    const real = await realpath(directory, { encoding: 'buffer' });
    if (!listed.isDirectory() || listed.dev !== seen.dev || listed.ino !== seen.ino || !real.equals(directory)) {
      throw new Error(`${prefix === '' ? 'the worktree' : utf8Path(prefix)} changed while it was read`);
    }
    for (const raw of names) {
      count += 1;
      if (count > limit) throw new Error(`more than ${String(limit)} entries are on disk`);
      const name = raw.toString('latin1');
      if (prefix === '' && name === '.git') continue;
      const path = prefix === '' ? name : `${prefix}/${name}`;
      const absolute = Buffer.concat([directory, separator, raw]);
      const info = await lstat(absolute, { bigint: true });
      if (info.isDirectory()) {
        await visit(absolute, path, info);
      } else if (info.isFile()) {
        found.set(path, await readFileEntry(absolute, info, path));
      } else if (info.isSymbolicLink()) {
        found.set(path, { mode: '120000', oid: blobId(await readlink(absolute, { encoding: 'buffer' })) });
      } else {
        found.set(path, 'special');
      }
    }
  };
  const top = Buffer.from(root, 'utf8');
  const info = await lstat(top, { bigint: true });
  if (!info.isDirectory() || (identity !== null && (info.dev !== identity.dev || info.ino !== identity.ino))) {
    throw new Error('the worktree directory is not the one prepare made');
  }
  await visit(top, '', info);
  return found;
}

/** A regular file's mode and blob id, read through a descriptor that is provably the file `lstat` saw. */
async function readFileEntry(absolute: Buffer, seen: BigIntStats, path: string): Promise<TreeEntry> {
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino) throw new Error(`${utf8Path(path)} changed while it was read`);
    const size = Number(opened.size);
    const hash = createHash('sha1').update(`blob ${String(size)}\0`, 'latin1');
    const chunk = Buffer.allocUnsafe(READ_CHUNK);
    let total = 0;
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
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

/** Every path where one tree differs from the base: added, removed, changed in content or mode, or not a blob at all. */
function changedPaths(base: ReadonlyMap<string, TreeEntry>, other: ReadonlyMap<string, DiskEntry>): string[] {
  const changed: string[] = [];
  for (const [path, entry] of base) {
    const now = other.get(path);
    if (now === undefined || now === 'special' || now.mode !== entry.mode || now.oid !== entry.oid) changed.push(path);
  }
  for (const path of other.keys()) if (!base.has(path)) changed.push(path);
  return changed;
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
  const local = await realOrResolved(decodeURIComponent(url.pathname));
  for (const root of protectedRoots) {
    if (overlaps(local, root)) return `the source ${local} overlaps ${root}`;
  }
  return null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
