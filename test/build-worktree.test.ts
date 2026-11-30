/**
 * Phase 5 build step 2: the Builder's worktree manager and scope confinement
 * (FOUNDER-ACT-20261129-BR-PHASE5-STEP2 A4 and B2; executor ruling B4, B8,
 * C3, D1 and D2; DEC-20260827-01 section 3.1). Real git, against local
 * fixture repositories fetched over `file:`; no network, no second user, no
 * enrolled Gateway.
 *
 * What is proven:
 *   - a scope comes only from a plan whose recomputed plan_hash is the bound
 *     one, with a repository, a full base commit and canonical scope paths;
 *     anything else yields none, and a copied scope is not one;
 *   - a path is in scope when it is a scope path or lies under one, never a
 *     sibling with the same prefix, never under `.git` in any letter case; a
 *     write is decided by the consumed path policy, so traversal, a symbolic
 *     link on the way and an absolute path outside the worktree are refused;
 *   - the worktree is a fresh clone at the base commit, on `buildroom-run`,
 *     with no remote and no credential, URL or include setting, mode 0700,
 *     at <parent>/<runtime room id>, and its files are the base tree;
 *   - nothing is made for an invalid request, a scope not made from an
 *     approved plan, another repository, an unbound room, a parent in, equal
 *     to or above the Gateway's directory or checkout (by real path), a
 *     source carrying a user name or password, not HTTPS to github.com nor a
 *     local file, or a local source in the Gateway's checkout;
 *   - one worktree per runtime room, execution and lifecycle room, even for
 *     two calls at once, for the same room or for two rooms; an existing
 *     directory is neither reused nor touched;
 *   - a base commit the source does not have, a submodule, and attributes
 *     that change file bytes at checkout leave no worktree behind (the SHA-1
 *     object-format check is defence in depth that no test reaches: fetching
 *     from a repository of another format into the SHA-1 clone fails first);
 *   - every later call needs the writer's execution id, worktree identity,
 *     fencing token and directory; an execution holds one worktree, once, and
 *     an earlier worktree's identity names nothing in a later one;
 *   - the inspection lists every change, committed or on disk, and stops the
 *     build at any change outside the scope (an edit, a deletion, a mode
 *     change, a retargeted link, an untracked build output, a committed
 *     change reverted on disk, a committed empty subtree, a name whose only
 *     difference is a leading byte order mark), at a run branch that does not
 *     descend from the base, at a HEAD that does not name the run branch, at
 *     a run branch that does not exist under its exact name (with a control:
 *     git's own lookup expands the name to another reference), at a submodule
 *     committed even in scope, at a `.git` replaced by a `.git` file or by a
 *     copy of the directory, at a planted `commondir`, alternates, grafts file
 *     or `reftable` directory or a metadata path made a symbolic link, at an
 *     object that does not hash to its id, at a worktree directory that is not
 *     the one made, and at a history or tree over its budget (a tree naming
 *     one subtree a thousand times over, at the default budget; lowered
 *     budgets, each with a control under the default); once stopped, every
 *     write and inspection is refused; a run branch kept in `packed-refs` is
 *     read from there;
 *   - a replace reference cannot hide a committed change (with a control: git
 *     itself, honouring it, sees none);
 *   - git reads none of the Builder's configuration: a promisor remote with a
 *     planted upload-pack program and a per-protocol allow setting runs
 *     nothing (with a control: the Builder's own git runs it), and a
 *     configuration git cannot parse changes nothing (with a control: the
 *     Builder's own git refuses it);
 *   - asked while a Builder process may write, the inspection refuses before
 *     comparing anything (a planted condition the comparison would stop the
 *     build at stops nothing), and it stops the build when the answer after
 *     the read is not yes; no write and no removal is allowed while it runs;
 *   - a refused write stops the build;
 *   - `inScope` and the consumed write policy agree on a line terminator under
 *     a scope path;
 *   - the inspection runs none of the Builder's hooks, fsmonitor, pager or
 *     external diff, and does not open a FIFO already in the worktree. The
 *     guards against a file or directory swapped while the walk runs (the
 *     descriptor and real-path checks) are race guards no fixture triggers;
 *   - removing a worktree takes its writer, leaves nothing, and frees the
 *     runtime room; the room worker's `isBound` can be the binding source.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { planHash, type CanonicalDocument } from '../packages/journal/src/plandoc.js';
import {
  approvedScope,
  checkWrite,
  inScope,
  isApprovedScope,
  type BuildScope,
} from '../packages/gateway-daemon/src/build-scope.js';
import {
  BuildWorktreeManager,
  RUN_BRANCH,
  blobId,
  INSPECTION_LIMITS,
  inspectionEnvironment,
  inspectionOptions,
  type BuildWorktreeDeps,
  type WorktreeHandle,
} from '../packages/gateway-daemon/src/build-worktree.js';
import { GatewayRoomWorker } from '../packages/gateway-daemon/src/room-worker.js';
import { RoomRuntime } from '../packages/gateway-daemon/src/room-runtime.js';
import { uuid } from './gateway-helpers.js';

const TARGET = 'MADVenturesLLC/founder-os-build-room';
const GIT = '/usr/bin/git';

const roots: string[] = [];
after(() => {
  for (const root of roots) {
    try {
      execFileSync('chmod', ['-R', 'u+rwx', root]);
    } catch {
      // nothing to restore
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function temporary(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'build-worktree-')));
  roots.push(root);
  return root;
}

/** git as the test (standing in for the Builder) runs it: no user configuration, a fixed identity. */
function gitBytes(cwd: string, ...args: string[]): Buffer {
  return execFileSync(GIT, ['-c', 'user.name=builder', '-c', 'user.email=builder@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
}

function git(cwd: string, ...args: string[]): string {
  return gitBytes(cwd, ...args).toString('utf8').trim();
}

/** git as the Builder runs it, with `input` on standard input. */
function gitIn(cwd: string, input: string, ...args: string[]): string {
  return execFileSync(GIT, args, {
    cwd,
    input,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

/** Point the run branch at a commit of `tree` on top of the base, as the Builder could. */
function commitOnRunBranch(dir: string, base: string, tree: string, parents: readonly string[] = [base]): string {
  const commit = git(dir, 'commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', 'built');
  git(dir, 'update-ref', `refs/heads/${RUN_BRANCH}`, commit);
  return commit;
}

interface Fixture {
  readonly dir: string;
  readonly url: string;
  readonly base: string;
}

/** A source repository: README.md, src/a.ts, src/b.ts, docs/guide.md, tools/run.sh (executable) and link -> README.md. */
function fixture(extra?: (dir: string) => void, staged?: (dir: string) => void): Fixture {
  const dir = join(temporary(), 'source');
  mkdirSync(dir);
  git(dir, '-c', 'init.defaultBranch=main', 'init', '--quiet');
  writeFileSync(join(dir, 'README.md'), 'readme\n');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 2;\n');
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'guide.md'), 'guide\n');
  mkdirSync(join(dir, 'tools'));
  writeFileSync(join(dir, 'tools', 'run.sh'), '#!/bin/sh\necho run\n');
  chmodSync(join(dir, 'tools', 'run.sh'), 0o755);
  symlinkSync('README.md', join(dir, 'link'));
  extra?.(dir);
  git(dir, 'add', '-A');
  staged?.(dir);
  git(dir, 'commit', '--quiet', '-m', 'base');
  return { dir, url: `file://${dir}`, base: git(dir, 'rev-parse', 'HEAD') };
}

function planDocument(base: string, scopePaths: readonly string[] = ['docs', 'src/a.ts'], repository = TARGET): CanonicalDocument {
  return {
    schema_version: 'plandoc/1',
    work_id: 'work-1',
    objective: 'change the docs and a',
    repository,
    base_sha: base,
    scope_paths: [...scopePaths],
  };
}

function scopeFor(base: string, scopePaths?: readonly string[], repository?: string): BuildScope {
  const document = planDocument(base, scopePaths, repository);
  const result = approvedScope({ document, planHash: planHash(document) });
  assert.ok(result.ok, result.ok ? '' : result.detail);
  return result.value;
}

interface Setup {
  readonly root: string;
  readonly parent: string;
  readonly gatewayDirectory: string;
  readonly gatewayCheckout: string;
  readonly bound: Set<string>;
  readonly manager: BuildWorktreeManager;
  readonly source: Fixture;
}

function setup(options: { source?: Fixture; deps?: Partial<BuildWorktreeDeps>; parent?: (root: string) => string } = {}): Setup {
  const root = temporary();
  const gatewayDirectory = join(root, 'gateway');
  const gatewayCheckout = join(root, 'gateway-checkout');
  mkdirSync(gatewayDirectory);
  mkdirSync(gatewayCheckout);
  const parent = options.parent?.(root) ?? join(root, 'worktrees');
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
  const source = options.source ?? fixture();
  const bound = new Set<string>();
  const manager = new BuildWorktreeManager(
    { worktreeParent: parent, gatewayDirectory, gatewayCheckout, targetRepository: TARGET },
    {
      isBound: (lifecycleRoomId, runtimeRoomId) => bound.has(`${lifecycleRoomId} ${runtimeRoomId}`),
      writersStopped: () => true,
      sourceUrl: () => source.url,
      gitPath: GIT,
      ...options.deps,
    },
  );
  return { root, parent, gatewayDirectory, gatewayCheckout, bound, manager, source };
}

function room(s: Setup): { lifecycleRoomId: string; runtimeRoomId: string; executionId: string } {
  const ids = { lifecycleRoomId: uuid(), runtimeRoomId: `room-${uuid()}`, executionId: uuid() };
  s.bound.add(`${ids.lifecycleRoomId} ${ids.runtimeRoomId}`);
  return ids;
}

async function prepared(s: Setup, scopePaths?: readonly string[]): Promise<WorktreeHandle> {
  const result = await s.manager.prepare({ ...room(s), scope: scopeFor(s.source.base, scopePaths) });
  assert.ok(result.ok, result.ok ? '' : `${result.refusal}: ${result.detail}`);
  return result.value;
}

function entries(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

describe('build-scope · a scope only from a plan whose hash matches', () => {
  const base = 'a'.repeat(40);

  it('makes a frozen scope from a matching plan, and a copy of it is not a scope', () => {
    const document = planDocument(base);
    const result = approvedScope({ document, planHash: planHash(document) });
    assert.ok(result.ok);
    assert.deepEqual(result.value, { planHash: planHash(document), repository: TARGET, baseSha: base, scopePaths: ['docs', 'src/a.ts'] });
    assert.ok(Object.isFrozen(result.value) && Object.isFrozen(result.value.scopePaths));
    assert.equal(isApprovedScope(result.value), true);
    assert.equal(isApprovedScope({ ...result.value }), false, 'a copy carries no approval');
    assert.equal(inScope({ ...result.value }, 'docs/x.md'), false, 'and is in scope of nothing');
  });

  it('refuses a plan changed after it was hashed, and a bound hash that is not a SHA-256', () => {
    const document = planDocument(base);
    const bound = planHash(document);
    const changed = { ...document, scope_paths: ['docs', 'src'] };
    const result = approvedScope({ document: changed, planHash: bound });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.refusal, 'plan_hash_mismatch');
    for (const planHashValue of ['', bound.toUpperCase(), bound.slice(1), 42]) {
      const bad = approvedScope({ document, planHash: planHashValue as string });
      assert.equal(!bad.ok && bad.refusal, 'plan_unreadable', String(planHashValue));
    }
    const uncanonical = approvedScope({ document: { x: 1.5 } as unknown as CanonicalDocument, planHash: bound });
    assert.equal(!uncanonical.ok && uncanonical.refusal, 'plan_unreadable');
  });

  it('refuses a plan with no owner/name repository, no full base commit, or scope paths that are not canonical', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ repository: 'not a repository' }, 'plan_unreadable'],
      [{ repository: 7 }, 'plan_unreadable'],
      [{ base_sha: 'abc123' }, 'plan_unreadable'],
      [{ base_sha: 'A'.repeat(40) }, 'plan_unreadable'],
      [{ scope_paths: [] }, 'scope_not_canonical'],
      [{ scope_paths: ['src', 'docs'] }, 'scope_not_canonical'],
      [{ scope_paths: ['docs', 'docs'] }, 'scope_not_canonical'],
      [{ scope_paths: ['src/../etc'] }, 'scope_not_canonical'],
      [{ scope_paths: ['src/*'] }, 'scope_not_canonical'],
      [{ scope_paths: ['src/'] }, 'scope_not_canonical'],
      [{ scope_paths: ['/etc'] }, 'scope_not_canonical'],
      [{ scope_paths: 'docs' }, 'scope_not_canonical'],
      [{ scope_paths: ['docs', 3] }, 'scope_not_canonical'],
    ];
    for (const [patch, refusal] of cases) {
      const document = { ...planDocument(base), ...patch } as CanonicalDocument;
      const result = approvedScope({ document, planHash: planHash(document) });
      assert.equal(!result.ok && result.refusal, refusal, JSON.stringify(patch));
    }
  });

  it('a path is in scope only as a scope path or under one; never a same-prefix sibling, never under .git', () => {
    const scope = scopeFor(base, ['.github', 'docs', 'src/a.ts']);
    for (const path of ['docs', 'docs/guide.md', 'docs/deep/er/x', 'src/a.ts', '.github/workflows/ci.yml']) {
      assert.equal(inScope(scope, path), true, path);
    }
    for (const path of [
      'docs2/x.md', 'src/a.tsx', 'src/a.ts.bak', 'src/b.ts', 'src', 'README.md',
      '.git', '.git/config', 'docs/.git/hooks/x', 'docs/.GIT/x', 'docs/.Git',
      '/docs/x', 'docs/../src/b.ts', 'docs//x', './docs/x', '',
    ]) {
      assert.equal(inScope(scope, path), false, path);
    }
    const gitScope = scopeFor(base, ['.git']);
    assert.equal(inScope(gitScope, '.git/hooks/pre-commit'), false, 'even a scope path naming .git admits nothing under it');
  });

  it('decides a write by the consumed path policy: containment, traversal, symbolic links, then the scope', () => {
    const root = temporary();
    mkdirSync(join(root, 'docs'));
    mkdirSync(join(root, 'src'));
    symlinkSync(tmpdir(), join(root, 'docs', 'out'));
    const scope = scopeFor(base);
    assert.ok(checkWrite(scope, root, 'docs/new.md').ok);
    assert.ok(checkWrite(scope, root, join(root, 'src', 'a.ts')).ok, 'an absolute path inside the worktree');
    const refused: [string, string][] = [
      ['src/b.ts', 'path_outside_scope'],
      ['docs/../src/b.ts', 'path_outside_scope'],
      ['docs/out/x.md', 'path_outside_scope'],
      [join(tmpdir(), 'x.md'), 'path_outside_scope'],
      ['', 'path_outside_scope'],
      ['docs/.git/config', 'path_in_git_metadata'],
      ['.GIT/hooks/pre-commit', 'path_in_git_metadata'],
    ];
    for (const [path, refusal] of refused) {
      const result = checkWrite(scope, root, path);
      assert.equal(!result.ok && result.refusal, refusal, path);
    }
    assert.equal(checkWrite({ ...scope }, root, 'docs/new.md').ok, false, 'a copied scope admits nothing');
  });

  it('agrees with the consumed policy on a line terminator under a scope path', () => {
    const root = temporary();
    mkdirSync(join(root, 'docs'));
    const scope = scopeFor(base);
    for (const path of ['docs/a\nb.md', 'docs/a\rb.md', 'docs/a\u2028b.md', 'docs/a\u2029b.md', 'docs/x\n']) {
      assert.equal(inScope(scope, path), false, JSON.stringify(path));
      assert.equal(checkWrite(scope, root, path).ok, false, JSON.stringify(path));
    }
    // CONTROL: characters a regular expression's `.` does match are in scope by both.
    for (const path of ['docs/a b.md', 'docs/a\tb.md', 'docs/a\u0085b.md']) {
      assert.equal(inScope(scope, path), true, JSON.stringify(path));
      assert.equal(checkWrite(scope, root, path).ok, true, JSON.stringify(path));
    }
  });
});

describe('build-worktree · the fresh clone', () => {
  it('is the base commit on buildroom-run, with no remote or credential, mode 0700, at <parent>/<runtime room>, and its files are the base tree', async () => {
    const s = setup();
    const handle = await prepared(s);
    assert.equal(handle.directory, join(s.parent, handle.runtimeRoomId));
    assert.equal(statSync(handle.directory).mode & 0o777, 0o700);
    assert.equal(git(handle.directory, 'rev-parse', 'HEAD'), s.source.base);
    assert.equal(git(handle.directory, 'symbolic-ref', 'HEAD'), `refs/heads/${RUN_BRANCH}`);
    assert.equal(git(handle.directory, 'remote'), '');
    const settings = git(handle.directory, 'config', '--local', '--name-only', '--list').split('\n');
    assert.deepEqual(settings.filter((name) => /^(remote|credential|url|include)/i.test(name)), []);
    assert.equal(handle.fencingToken, 1);
    assert.match(handle.worktreeId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(handle.baseSha, s.source.base);
    const inspection = await s.manager.inspect(handle);
    assert.ok(inspection.ok);
    assert.deepEqual(inspection.value, { head: s.source.base, changed: [] });
  });

  it('hashes a blob as git does', () => {
    const dir = temporary();
    writeFileSync(join(dir, 'f'), 'readme\n');
    assert.equal(blobId(Buffer.from('readme\n')), git(dir, 'hash-object', 'f'));
  });

  it('reads objects through a scratch repository: no Builder configuration or reference, hooks, replace references, commit graph, multi-pack index, pager, transport or lazy fetch', () => {
    const options = inspectionOptions('/s');
    for (const option of [
      '--no-pager', '--no-replace-objects', '--git-dir=/s', 'core.hooksPath=/dev/null', 'core.fsmonitor=false',
      'core.commitGraph=false', 'core.multiPackIndex=false', 'protocol.allow=never',
    ]) {
      assert.ok(options.includes(option), option);
    }
    assert.equal(options.some((option) => option.startsWith('--work-tree')), false);
    const env = inspectionEnvironment('/w/.git/objects');
    assert.equal(env['GIT_OBJECT_DIRECTORY'], '/w/.git/objects');
    assert.equal(env['GIT_ALLOW_PROTOCOL'], '', 'an empty allow list refuses every transport, whatever the configuration says');
    assert.equal(env['GIT_NO_LAZY_FETCH'], '1');
    assert.equal(env['GIT_NO_REPLACE_OBJECTS'], '1');
    assert.equal(env['GIT_GRAFT_FILE'], '/dev/null');
    assert.equal(env['GIT_CONFIG_GLOBAL'], '/dev/null');
    assert.equal(env['GIT_CONFIG_NOSYSTEM'], '1');
  });

  it('will not run without a binding source and a quiescence source', () => {
    const config = { worktreeParent: '/w', gatewayDirectory: '/g', gatewayCheckout: '/c', targetRepository: TARGET };
    assert.throws(() => new BuildWorktreeManager(config, { writersStopped: () => true } as unknown as BuildWorktreeDeps), /isBound/);
    assert.throws(() => new BuildWorktreeManager(config, { isBound: () => true } as unknown as BuildWorktreeDeps), /writersStopped/);
    for (const objects of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => new BuildWorktreeManager(config, { isBound: () => true, writersStopped: () => true, limits: { objects } }), /limits\.objects/);
    }
    assert.deepEqual(INSPECTION_LIMITS, { objects: 200_000, treeEntries: 1_000_000, diskEntries: 1_000_000 });
  });
});

describe('build-worktree · nothing is made where it must not be', () => {
  it('refuses an invalid request, an unapproved scope, another repository and an unbound room, making nothing', async () => {
    const s = setup();
    const scope = scopeFor(s.source.base);
    const ids = room(s);
    const cases: [Record<string, unknown>, string][] = [
      [{ lifecycleRoomId: 'x' }, 'request_invalid'],
      [{ runtimeRoomId: uuid() }, 'request_invalid'],
      [{ executionId: 'not-a-uuid' }, 'request_invalid'],
      [{ scope: { ...scope } }, 'scope_not_approved'],
      [{ scope: scopeFor(s.source.base, undefined, 'MADVenturesLLC/FounderOS') }, 'repository_not_target'],
      [{ runtimeRoomId: `room-${uuid()}` }, 'room_not_bound'],
    ];
    for (const [patch, refusal] of cases) {
      const result = await s.manager.prepare({ ...ids, scope, ...patch } as never);
      assert.equal(!result.ok && result.refusal, refusal, JSON.stringify(Object.keys(patch)));
    }
    const throwing = setup({ deps: { isBound: () => { throw new Error('boom'); } } });
    const thrown = await throwing.manager.prepare({ ...room(throwing), scope: scopeFor(throwing.source.base) });
    assert.equal(!thrown.ok && thrown.refusal, 'room_not_bound');
    assert.deepEqual(entries(s.parent), []);
    assert.deepEqual(entries(throwing.parent), []);
  });

  it('refuses a parent in, equal to or above the Gateway\'s directory or checkout, by real path, and a parent that does not exist', async () => {
    const parents: ((root: string) => string)[] = [
      (root) => join(root, 'gateway', 'worktrees'),
      (root) => join(root, 'gateway-checkout'),
      (root) => join(root, 'gateway-checkout', 'nested'),
      (root) => root,
      (root) => {
        mkdirSync(join(root, 'gateway'), { recursive: true });
        symlinkSync(join(root, 'gateway'), join(root, 'via-link'));
        return join(root, 'via-link');
      },
    ];
    for (const parent of parents) {
      const s = setup({ parent });
      const result = await s.manager.prepare({ ...room(s), scope: scopeFor(s.source.base) });
      assert.equal(!result.ok && result.refusal, 'location_protected', s.parent);
      assert.deepEqual(entries(join(s.root, 'gateway')).filter((name) => name.startsWith('room-')), []);
    }
    const missing = setup();
    rmSync(missing.parent, { recursive: true });
    const result = await missing.manager.prepare({ ...room(missing), scope: scopeFor(missing.source.base) });
    assert.equal(!result.ok && result.refusal, 'location_protected');
  });

  it('refuses a source with a user name or password, a query, another protocol or host, or a local path in the Gateway\'s checkout', async () => {
    const urls: ((s: { gatewayCheckout: string }) => string)[] = [
      () => 'https://user:token@github.com/MADVenturesLLC/founder-os-build-room.git',
      () => 'https://user@github.com/MADVenturesLLC/founder-os-build-room.git',
      () => 'https://github.com/MADVenturesLLC/founder-os-build-room.git?x=1',
      () => 'http://github.com/MADVenturesLLC/founder-os-build-room.git',
      () => 'https://example.com/MADVenturesLLC/founder-os-build-room.git',
      () => 'ssh://git@github.com/MADVenturesLLC/founder-os-build-room.git',
      () => 'git@github.com:MADVenturesLLC/founder-os-build-room.git',
      (s) => `file://${s.gatewayCheckout}`,
      (s) => `file://${join(s.gatewayCheckout, 'sub')}`,
    ];
    for (const url of urls) {
      let gatewayCheckout = '';
      const s = setup({ deps: { sourceUrl: () => url({ gatewayCheckout }) } });
      gatewayCheckout = s.gatewayCheckout;
      const result = await s.manager.prepare({ ...room(s), scope: scopeFor(s.source.base) });
      assert.equal(!result.ok && result.refusal, 'source_refused', url({ gatewayCheckout }));
      assert.deepEqual(entries(s.parent), []);
    }
  });

  it('holds one worktree per runtime room, execution and lifecycle room, even for two calls at once', async () => {
    const s = setup();
    const ids = room(s);
    const scope = scopeFor(s.source.base);
    const [first, second] = await Promise.all([s.manager.prepare({ ...ids, scope }), s.manager.prepare({ ...ids, scope })]);
    assert.ok(first.ok);
    assert.equal(!second.ok && second.refusal, 'worktree_held');
    const again = await s.manager.prepare({ ...ids, scope });
    assert.equal(!again.ok && again.refusal, 'worktree_held');
    const sameExecution = room(s);
    const byExecution = await s.manager.prepare({ ...sameExecution, executionId: ids.executionId, scope });
    assert.equal(!byExecution.ok && byExecution.refusal, 'worktree_held');
    const sameLifecycle = { ...room(s), lifecycleRoomId: ids.lifecycleRoomId };
    s.bound.add(`${sameLifecycle.lifecycleRoomId} ${sameLifecycle.runtimeRoomId}`);
    const byLifecycle = await s.manager.prepare({ ...sameLifecycle, scope });
    assert.equal(!byLifecycle.ok && byLifecycle.refusal, 'worktree_held');
    assert.deepEqual(entries(s.parent), [ids.runtimeRoomId]);
  });

  it('reserves the execution and the lifecycle room as well, so two calls at once for two rooms cannot share either', async () => {
    const s = setup();
    const scope = scopeFor(s.source.base);
    const a = room(s);
    const b = room(s);
    const byExecution = await Promise.all([s.manager.prepare({ ...a, scope }), s.manager.prepare({ ...b, executionId: a.executionId, scope })]);
    assert.deepEqual(byExecution.map((result) => (result.ok ? 'ok' : result.refusal)), ['ok', 'worktree_held']);
    const c = room(s);
    const d = { ...room(s), lifecycleRoomId: c.lifecycleRoomId };
    s.bound.add(`${d.lifecycleRoomId} ${d.runtimeRoomId}`);
    const byLifecycle = await Promise.all([s.manager.prepare({ ...c, scope }), s.manager.prepare({ ...d, scope })]);
    assert.deepEqual(byLifecycle.map((result) => (result.ok ? 'ok' : result.refusal)), ['ok', 'worktree_held']);
    assert.deepEqual(entries(s.parent), [a.runtimeRoomId, c.runtimeRoomId].sort());
  });

  it('neither reuses nor touches a directory that already exists, as after a restart', async () => {
    const s = setup();
    const ids = room(s);
    mkdirSync(join(s.parent, ids.runtimeRoomId));
    writeFileSync(join(s.parent, ids.runtimeRoomId, 'left-from-before'), 'x');
    const result = await s.manager.prepare({ ...ids, scope: scopeFor(s.source.base) });
    assert.equal(!result.ok && result.refusal, 'worktree_exists');
    assert.deepEqual(entries(join(s.parent, ids.runtimeRoomId)), ['left-from-before']);
  });

  it('leaves nothing behind for a base the source lacks, a submodule, or attributes that change bytes at checkout', async () => {
    const lacking = setup();
    const missingBase = 'f'.repeat(40);
    const noBase = await lacking.manager.prepare({ ...room(lacking), scope: scopeFor(missingBase) });
    assert.equal(!noBase.ok && noBase.refusal, 'clone_failed');
    assert.deepEqual(entries(lacking.parent), []);

    const withSubmodule = fixture(undefined, (dir) => {
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/sub`);
    });
    const submodule = setup({ source: withSubmodule });
    const sub = await submodule.manager.prepare({ ...room(submodule), scope: scopeFor(withSubmodule.base) });
    assert.equal(!sub.ok && sub.refusal, 'unsupported_tree');
    assert.deepEqual(entries(submodule.parent), []);

    const withCrlf = fixture((dir) => {
      writeFileSync(join(dir, '.gitattributes'), '*.txt text eol=crlf\n');
      writeFileSync(join(dir, 'notes.txt'), 'one\ntwo\n');
    });
    const crlf = setup({ source: withCrlf });
    const mismatch = await crlf.manager.prepare({ ...room(crlf), scope: scopeFor(withCrlf.base) });
    assert.equal(!mismatch.ok && mismatch.refusal, 'checkout_mismatch');
    assert.deepEqual(!mismatch.ok && mismatch.paths, ['notes.txt']);
    assert.deepEqual(entries(crlf.parent), []);
  });
});

describe('build-worktree · one writer', () => {
  it('refuses a call that does not present the writer\'s execution, fencing token and directory', async () => {
    const s = setup();
    const handle = await prepared(s);
    const strangers: WorktreeHandle[] = [
      { ...handle, executionId: uuid() },
      { ...handle, worktreeId: uuid() },
      { ...handle, fencingToken: 2 },
      { ...handle, directory: s.parent },
      { ...handle, runtimeRoomId: `room-${uuid()}` },
    ];
    for (const stranger of strangers) {
      const write = s.manager.checkWrite(stranger, 'docs/x.md');
      assert.equal(!write.ok && write.refusal, 'not_writer');
      const inspection = await s.manager.inspect(stranger);
      assert.equal(!inspection.ok && inspection.refusal, 'not_writer');
      const removal = await s.manager.remove(stranger);
      assert.equal(!removal.ok && removal.refusal, 'not_writer');
    }
    assert.ok(existsSync(handle.directory));
    assert.equal(s.manager.stoppedReason(handle.runtimeRoomId), null, 'a stranger stops nothing');
  });

  it('gives an execution one worktree, once, and an earlier worktree\'s handle names nothing in a later one in the same room', async () => {
    const s = setup();
    const ids = room(s);
    const scope = scopeFor(s.source.base);
    const first = await s.manager.prepare({ ...ids, scope });
    assert.ok(first.ok);
    assert.ok((await s.manager.remove(first.value)).ok);
    const reused = await s.manager.prepare({ ...ids, scope });
    assert.equal(!reused.ok && reused.refusal, 'execution_reused');
    assert.deepEqual(entries(s.parent), []);
    const second = await s.manager.prepare({ ...ids, executionId: uuid(), scope });
    assert.ok(second.ok);
    assert.equal(second.value.fencingToken, first.value.fencingToken, 'the consumed machine starts every acquisition at token 1');
    assert.notEqual(second.value.worktreeId, first.value.worktreeId);
    for (const stale of [first.value, { ...second.value, worktreeId: first.value.worktreeId }]) {
      const write = s.manager.checkWrite(stale, 'docs/x.md');
      assert.equal(!write.ok && write.refusal, 'not_writer');
      const inspection = await s.manager.inspect(stale);
      assert.equal(!inspection.ok && inspection.refusal, 'not_writer');
    }
    assert.ok((await s.manager.inspect(second.value)).ok);
  });
});

describe('build-worktree · the inspection', () => {
  it('lists in-scope changes, committed and on disk, sorted, with the new head', async () => {
    const s = setup();
    const handle = await prepared(s);
    writeFileSync(join(handle.directory, 'src', 'a.ts'), 'export const a = 3;\n');
    const onDisk = await s.manager.inspect(handle);
    assert.ok(onDisk.ok);
    assert.deepEqual(onDisk.value.changed, ['src/a.ts']);
    writeFileSync(join(handle.directory, 'docs', 'new.md'), 'new\n');
    git(handle.directory, 'add', '-A');
    git(handle.directory, 'commit', '--quiet', '-m', 'build');
    writeFileSync(join(handle.directory, 'docs', 'guide.md'), 'guide, edited\n');
    const head = git(handle.directory, 'rev-parse', 'HEAD');
    const after = await s.manager.inspect(handle);
    assert.ok(after.ok);
    assert.deepEqual(after.value, { head, changed: ['docs/guide.md', 'docs/new.md', 'src/a.ts'] });
  });

  const violations: [string, (dir: string) => void, readonly string[]][] = [
    ['an edit outside the scope', (dir) => writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 9;\n'), ['src/b.ts']],
    ['a deletion outside the scope', (dir) => unlinkSync(join(dir, 'README.md')), ['README.md']],
    ['a mode change outside the scope', (dir) => chmodSync(join(dir, 'src', 'b.ts'), 0o755), ['src/b.ts']],
    ['an executable bit dropped outside the scope', (dir) => chmodSync(join(dir, 'tools', 'run.sh'), 0o644), ['tools/run.sh']],
    ['a retargeted link outside the scope', (dir) => { unlinkSync(join(dir, 'link')); symlinkSync('src/b.ts', join(dir, 'link')); }, ['link']],
    ['an untracked build output', (dir) => { mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true }); writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), ''); }, ['node_modules/x/index.js']],
    ['a committed change reverted on disk', (dir) => {
      writeFileSync(join(dir, 'README.md'), 'changed\n');
      git(dir, 'commit', '--quiet', '-am', 'out of scope');
      writeFileSync(join(dir, 'README.md'), 'readme\n');
    }, ['README.md']],
    ['a nested .git directory', (dir) => { mkdirSync(join(dir, 'docs', '.git')); writeFileSync(join(dir, 'docs', '.git', 'config'), ''); }, ['docs/.git/config']],
    ['a name that differs from a scope path only by a leading byte order mark', (dir) => {
      mkdirSync(join(dir, '\uFEFFdocs'));
      writeFileSync(join(dir, '\uFEFFdocs', 'x.md'), 'x\n');
    }, ['\uFEFFdocs/x.md']],
  ];
  for (const [name, change, paths] of violations) {
    it(`stops the build at ${name}, and refuses every write and inspection after`, async () => {
      const s = setup();
      const handle = await prepared(s);
      change(handle.directory);
      const result = await s.manager.inspect(handle);
      assert.equal(!result.ok && result.refusal, 'scope_violation');
      assert.deepEqual(!result.ok && result.paths, paths);
      assert.match(s.manager.stoppedReason(handle.runtimeRoomId) ?? '', /^scope_violation/);
      const write = s.manager.checkWrite(handle, 'docs/ok.md');
      assert.equal(!write.ok && write.refusal, 'build_stopped');
      const again = await s.manager.inspect(handle);
      assert.equal(!again.ok && again.refusal, 'build_stopped');
    });
  }

  it('follows no link, does not loop on a link to a directory, and opens no FIFO', async () => {
    const s = setup();
    const handle = await prepared(s);
    symlinkSync('..', join(handle.directory, 'docs', 'up'));
    symlinkSync('/etc/passwd', join(handle.directory, 'docs', 'passwd'));
    execFileSync('mkfifo', [join(handle.directory, 'docs', 'fifo')]);
    const result = await s.manager.inspect(handle);
    assert.ok(result.ok, result.ok ? '' : `${result.refusal}: ${result.detail}`);
    assert.deepEqual(result.value.changed, ['docs/fifo', 'docs/passwd', 'docs/up']);
  });

  it('stops the build at a run branch that does not descend from the base', async () => {
    const s = setup();
    const handle = await prepared(s);
    const orphan = git(handle.directory, 'commit-tree', `${s.source.base}^{tree}`, '-m', 'unrelated');
    git(handle.directory, 'update-ref', `refs/heads/${RUN_BRANCH}`, orphan);
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'history_rewritten');
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('stops the build at a HEAD that is not the run branch\'s commit', async () => {
    const s = setup();
    const handle = await prepared(s);
    writeFileSync(join(handle.directory, 'README.md'), 'changed\n');
    git(handle.directory, 'commit', '--quiet', '-am', 'out of scope, on the run branch');
    git(handle.directory, 'checkout', '--quiet', '--detach', s.source.base);
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'head_detached');
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('stops the build at a submodule committed anywhere, even under a scope path', async () => {
    const s = setup();
    const handle = await prepared(s);
    git(handle.directory, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},docs/sub`);
    git(handle.directory, 'commit', '--quiet', '-m', 'a submodule in scope');
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'unsupported_tree');
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('reads past a replace reference: a committed change it hides still stops the build', async () => {
    const s = setup();
    const handle = await prepared(s);
    const dir = handle.directory;
    writeFileSync(join(dir, 'README.md'), 'changed\n');
    git(dir, 'commit', '--quiet', '-am', 'out of scope');
    const hidden = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'README.md'), 'readme\n');
    const innocent = git(dir, 'commit-tree', `${s.source.base}^{tree}`, '-p', s.source.base, '-m', 'innocent');
    git(dir, 'replace', hidden, innocent);
    // CONTROL: git, honouring the replace reference, sees no change at all.
    assert.equal(git(dir, 'diff-tree', '-r', '--name-only', s.source.base, 'HEAD'), '');
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'scope_violation');
    assert.deepEqual(!result.ok && result.paths, ['README.md']);
  });

  it('checks every object against its id: an object forged in the Builder\'s store stops the build', async () => {
    const s = setup();
    const handle = await prepared(s);
    const dir = handle.directory;
    writeFileSync(join(dir, 'README.md'), 'changed\n');
    git(dir, 'commit', '--quiet', '-am', 'out of scope');
    const hidden = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'README.md'), 'readme\n');
    const innocent = git(dir, 'commit-tree', `${s.source.base}^{tree}`, '-p', s.source.base, '-m', 'innocent');
    const content = gitBytes(dir, 'cat-file', 'commit', innocent);
    const loose = join(dir, '.git', 'objects', hidden.slice(0, 2), hidden.slice(2));
    chmodSync(loose, 0o644);
    writeFileSync(loose, deflateSync(Buffer.concat([Buffer.from(`commit ${String(content.length)}\0`, 'latin1'), content])));
    // CONTROL: git now hands out the innocent commit under the hidden one's id.
    assert.equal(gitBytes(dir, 'cat-file', 'commit', hidden).equals(content), true);
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'metadata_replaced');
    assert.match(!result.ok ? result.detail : '', /does not hash to it/);
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('stops the build at a planted commondir, alternates or grafts file, or metadata made a symbolic link', async () => {
    const plants: [string, (git: string) => void][] = [
      ['commondir', (meta) => writeFileSync(join(meta, 'commondir'), '../elsewhere\n')],
      ['alternates', (meta) => writeFileSync(join(meta, 'objects', 'info', 'alternates'), '/nonexistent/objects\n')],
      ['http-alternates', (meta) => writeFileSync(join(meta, 'objects', 'info', 'http-alternates'), 'https://example.invalid/objects\n')],
      ['grafts', (meta) => { mkdirSync(join(meta, 'info'), { recursive: true }); writeFileSync(join(meta, 'info', 'grafts'), ''); }],
      ['a reftable directory', (meta) => mkdirSync(join(meta, 'reftable'))],
      ['a linked config', (meta) => { renameSync(join(meta, 'config'), join(meta, 'config.real')); symlinkSync('config.real', join(meta, 'config')); }],
      ['linked objects', (meta) => { renameSync(join(meta, 'objects'), join(meta, 'objects.real')); symlinkSync('objects.real', join(meta, 'objects')); }],
      ['a linked HEAD', (meta) => { renameSync(join(meta, 'HEAD'), join(meta, 'HEAD.real')); symlinkSync('HEAD.real', join(meta, 'HEAD')); }],
    ];
    for (const [name, plant] of plants) {
      const s = setup();
      const handle = await prepared(s);
      plant(join(handle.directory, '.git'));
      const result = await s.manager.inspect(handle);
      assert.equal(!result.ok && result.refusal, 'metadata_replaced', name);
      assert.ok(s.manager.stoppedReason(handle.runtimeRoomId), name);
    }
  });

  it('stops the build when the worktree directory is no longer the one made', async () => {
    const s = setup();
    const handle = await prepared(s);
    renameSync(handle.directory, join(s.root, 'away'));
    execFileSync('cp', ['-R', '-p', join(s.root, 'away'), handle.directory]);
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'inspection_failed');
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('reads nothing while a Builder process may write, and stops the build when one could have written during the read', async () => {
    let answers: (boolean | 'throw')[] = [];
    const s = setup({
      deps: {
        writersStopped: () => {
          const answer = answers.shift() ?? true;
          if (answer === 'throw') throw new Error('cannot tell');
          return answer;
        },
      },
    });
    const handle = await prepared(s);
    // A condition the comparison stops the build at: if it ran, the build would stop.
    const planted = join(handle.directory, '.git', 'commondir');
    writeFileSync(planted, '../elsewhere\n');
    for (const before of [false, 'throw'] as const) {
      answers = [before];
      const active = await s.manager.inspect(handle);
      assert.equal(!active.ok && active.refusal, 'writers_active', String(before));
      assert.equal(s.manager.stoppedReason(handle.runtimeRoomId), null, 'nothing was compared, so nothing is judged');
    }
    unlinkSync(planted);
    answers = [true, false];
    const during = await s.manager.inspect(handle);
    assert.equal(!during.ok && during.refusal, 'inspection_failed');
    assert.match(s.manager.stoppedReason(handle.runtimeRoomId) ?? '', /while it was read/);
  });

  it('allows no write and no removal while the worktree is being inspected', async () => {
    let hold: Promise<boolean> | null = null;
    const s = setup({ deps: { writersStopped: () => hold ?? true } });
    const handle = await prepared(s);
    let release: (value: boolean) => void = () => undefined;
    hold = new Promise<boolean>((resolvePromise) => {
      release = resolvePromise;
    });
    const inspection = s.manager.inspect(handle);
    const write = s.manager.checkWrite(handle, 'docs/new.md');
    assert.equal(!write.ok && write.refusal, 'worktree_busy');
    const removal = await s.manager.remove(handle);
    assert.equal(!removal.ok && removal.refusal, 'worktree_busy');
    hold = null;
    release(true);
    const result = await inspection;
    assert.ok(result.ok);
    assert.equal(s.manager.stoppedReason(handle.runtimeRoomId), null, 'a refusal for a busy worktree stops nothing');
    assert.ok(s.manager.checkWrite(handle, 'docs/new.md').ok);
  });

  it('stops the build when .git is no longer the clone\'s directory', async () => {
    const s = setup();
    const handle = await prepared(s);
    const moved = join(s.root, 'moved-git');
    execFileSync('mv', [join(handle.directory, '.git'), moved]);
    writeFileSync(join(handle.directory, '.git'), `gitdir: ${moved}\n`);
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'metadata_replaced');
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('stops the build when .git is replaced by a copy of itself', async () => {
    const s = setup();
    const handle = await prepared(s);
    execFileSync('cp', ['-R', '-p', join(handle.directory, '.git'), join(handle.directory, 'git-copy')]);
    renameSync(join(handle.directory, '.git'), join(s.root, 'original-git'));
    renameSync(join(handle.directory, 'git-copy'), join(handle.directory, '.git'));
    // CONTROL: the copy is a working repository at the base.
    assert.equal(git(handle.directory, 'rev-parse', 'HEAD'), s.source.base);
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'metadata_replaced');
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('runs none of the Builder\'s hooks, fsmonitor, pager or external diff', async () => {
    const s = setup();
    const handle = await prepared(s);
    const marker = join(s.root, 'ran');
    const script = join(s.root, 'hostile.sh');
    writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\n`);
    chmodSync(script, 0o755);
    const hooks = join(handle.directory, '.git', 'hooks');
    for (const hook of ['post-checkout', 'pre-commit', 'post-index-change', 'reference-transaction', 'fsmonitor-watchman', 'pre-auto-gc']) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\necho "${hook}" >> ${marker}\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    for (const [key, value] of [['core.fsmonitor', script], ['core.pager', script], ['diff.external', script], ['core.hooksPath', hooks], ['pager.diff-tree', script], ['pager.cat-file', script], ['pager.rev-parse', script], ['core.sshCommand', script]] as const) {
      git(handle.directory, 'config', '--local', key, value);
    }
    writeFileSync(join(handle.directory, 'src', 'a.ts'), 'export const a = 4;\n');
    const result = await s.manager.inspect(handle);
    assert.ok(result.ok, result.ok ? '' : `${result.refusal}: ${result.detail}`);
    assert.deepEqual(result.value.changed, ['src/a.ts']);
    assert.equal(existsSync(marker), false, 'nothing the Builder planted ran');
    // CONTROL: what was planted is live. Porcelain run in the same worktree
    // honours it, so the inspection's silence above is its own doing.
    git(handle.directory, 'status', '--porcelain');
    assert.equal(existsSync(marker), true, 'git status ran a planted command');
  });
});

describe('build-worktree · git reads none of the Builder\'s configuration or references', () => {
  it('runs nothing a promisor remote and a per-protocol allow setting name, where the Builder\'s own git runs it', async () => {
    const s = setup();
    const handle = await prepared(s);
    const dir = handle.directory;
    writeFileSync(join(dir, 'docs', 'guide.md'), 'guide, edited\n');
    git(dir, 'commit', '--quiet', '-am', 'in scope');
    const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
    unlinkSync(join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    const marker = join(s.root, 'upload-pack-ran');
    const program = join(s.root, 'upload-pack.sh');
    writeFileSync(program, `#!/bin/sh\necho ran >> ${marker}\nexit 1\n`);
    chmodSync(program, 0o755);
    for (const [key, value] of [
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', `file://${s.source.dir}`],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.uploadpack', program],
      ['protocol.file.allow', 'always'],
      ['include.path', join(s.root, 'included-config')],
    ] as const) {
      git(dir, 'config', '--local', key, value);
    }
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'inspection_failed');
    assert.match(!result.ok ? result.detail : '', /is not in the worktree's object store/);
    assert.equal(existsSync(marker), false, 'the planted program did not run');
    // CONTROL: the Builder's own git, even told protocol.allow=never on its command line, runs it.
    assert.throws(() => git(dir, '-c', 'protocol.allow=never', 'cat-file', '-p', tree));
    assert.equal(existsSync(marker), true, 'the Builder\'s git ran the planted program');
  });

  it('is not stopped by a configuration git cannot parse, which stops the Builder\'s own git', async () => {
    const s = setup();
    const handle = await prepared(s);
    writeFileSync(join(handle.directory, 'docs', 'guide.md'), 'guide, edited\n');
    git(handle.directory, 'commit', '--quiet', '-am', 'in scope');
    writeFileSync(join(handle.directory, '.git', 'config'), '[[[ not a configuration\n');
    // CONTROL: the Builder's own git cannot run in that repository now.
    assert.throws(() => git(handle.directory, 'rev-parse', 'HEAD'));
    const result = await s.manager.inspect(handle);
    assert.ok(result.ok, result.ok ? '' : `${result.refusal}: ${result.detail}`);
    assert.deepEqual(result.value.changed, ['docs/guide.md']);
  });

  it('reads the run branch by its exact name: a reference git\'s lookup expands to is not it', async () => {
    const s = setup();
    const handle = await prepared(s);
    const dir = handle.directory;
    writeFileSync(join(dir, 'README.md'), 'changed\n');
    git(dir, 'commit', '--quiet', '-am', 'out of scope');
    git(dir, 'update-ref', `refs/tags/refs/heads/${RUN_BRANCH}`, s.source.base);
    git(dir, 'checkout', '--quiet', '--detach', s.source.base);
    git(dir, 'update-ref', '-d', `refs/heads/${RUN_BRANCH}`);
    // CONTROL: git's own lookup of the run branch's full name finds the other reference.
    assert.equal(git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${RUN_BRANCH}`), s.source.base);
    const detached = await s.manager.inspect(handle);
    assert.equal(!detached.ok && detached.refusal, 'head_detached');

    const t = setup();
    const second = await prepared(t);
    git(second.directory, 'update-ref', `refs/tags/refs/heads/${RUN_BRANCH}`, t.source.base);
    git(second.directory, 'update-ref', '-d', `refs/heads/${RUN_BRANCH}`);
    const missing = await t.manager.inspect(second);
    assert.equal(!missing.ok && missing.refusal, 'inspection_failed');
    assert.match(!missing.ok ? missing.detail : '', /does not exist/);
  });

  it('reads a run branch kept in packed-refs', async () => {
    const s = setup();
    const handle = await prepared(s);
    const dir = handle.directory;
    writeFileSync(join(dir, 'README.md'), 'changed\n');
    git(dir, 'commit', '--quiet', '-am', 'out of scope');
    git(dir, 'pack-refs', '--all', '--prune');
    assert.equal(existsSync(join(dir, '.git', 'refs', 'heads', RUN_BRANCH)), false, 'the loose file is gone');
    writeFileSync(join(dir, 'README.md'), 'readme\n');
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'scope_violation');
    assert.deepEqual(!result.ok && result.paths, ['README.md']);
  });
});

describe('build-worktree · every walk has a budget', () => {
  /** A tree of `leaves` blobs, and one naming it `copies` times; answers the second. */
  function expansion(dir: string, copies: number, leaves: number): string {
    const blob = gitIn(dir, 'x\n', 'hash-object', '-w', '--stdin');
    const inner = gitIn(dir, Array.from({ length: leaves }, (_, i) => `100644 blob ${blob}\tf${String(i)}\n`).join(''), 'mktree');
    return gitIn(dir, Array.from({ length: copies }, (_, i) => `040000 tree ${inner}\td${String(i)}\n`).join(''), 'mktree');
  }

  /** The base tree with `entry` added under docs/. */
  function baseWith(dir: string, base: string, mode: string, type: string, oid: string, name: string): string {
    const docs = git(dir, 'rev-parse', `${base}:docs`);
    const listing = gitIn(dir, '', 'ls-tree', docs);
    const newDocs = gitIn(dir, `${listing}\n${mode} ${type} ${oid}\t${name}\n`, 'mktree');
    const top = gitIn(dir, '', 'ls-tree', base).split('\n').filter((line) => !line.endsWith('\tdocs'));
    return gitIn(dir, `${top.join('\n')}\n040000 tree ${newDocs}\tdocs\n`, 'mktree');
  }

  it('stops the build at a tree that names one subtree a thousand times over, before it holds every path', async () => {
    const s = setup();
    const handle = await prepared(s);
    const dir = handle.directory;
    const wide = expansion(dir, 1000, 1100);
    commitOnRunBranch(dir, s.source.base, baseWith(dir, s.source.base, '040000', 'tree', wide, 'wide'));
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'unsupported_tree');
    assert.match(!result.ok ? result.detail : '', /more than 1000000 entries/);
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
  });

  it('counts tree entries path by path, against a lowered budget, where the default admits the same tree', async () => {
    const make = (limits?: { treeEntries: number }) => setup(limits === undefined ? {} : { deps: { limits } });
    for (const [s, expected] of [[make({ treeEntries: 20 }), 'unsupported_tree'], [make(), 'ok']] as const) {
      const handle = await prepared(s);
      const dir = handle.directory;
      commitOnRunBranch(dir, s.source.base, baseWith(dir, s.source.base, '040000', 'tree', expansion(dir, 4, 4), 'x'));
      const result = await s.manager.inspect(handle);
      assert.equal(result.ok ? 'ok' : result.refusal, expected);
      if (result.ok) assert.equal(result.value.changed.length, 16, 'four copies of four leaves, each a path of its own');
    }
  });

  it('bounds the commits a history names, against a lowered budget, where the default admits the same history', async () => {
    for (const [limits, expected] of [[{ objects: 3 }, 'inspection_failed'], [undefined, 'ok']] as const) {
      const s = setup(limits === undefined ? {} : { deps: { limits } });
      const handle = await prepared(s);
      const dir = handle.directory;
      const tree = git(dir, 'rev-parse', `${s.source.base}^{tree}`);
      const sides = [1, 2, 3].map((n) => git(dir, 'commit-tree', tree, '-p', s.source.base, '-m', `side ${String(n)}`));
      commitOnRunBranch(dir, s.source.base, tree, [s.source.base, ...sides]);
      const result = await s.manager.inspect(handle);
      assert.equal(result.ok ? 'ok' : result.refusal, expected);
      if (!result.ok) assert.match(result.detail, /names more than 3 commits/);
    }
  });

  it('counts a committed empty subtree as a path of its own', async () => {
    const s = setup();
    const handle = await prepared(s);
    const dir = handle.directory;
    const empty = gitIn(dir, '', 'mktree');
    const top = gitIn(dir, '', 'ls-tree', s.source.base);
    commitOnRunBranch(dir, s.source.base, gitIn(dir, `${top}\n040000 tree ${empty}\tempty\n`, 'mktree'));
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'scope_violation');
    assert.deepEqual(!result.ok && result.paths, ['empty']);
  });
});

describe('build-worktree · a refused write stops the build', () => {
  it('allows a write in scope, and stops the build at one outside it', async () => {
    const s = setup();
    const handle = await prepared(s);
    assert.ok(s.manager.checkWrite(handle, 'docs/new.md').ok);
    const refused = s.manager.checkWrite(handle, 'src/b.ts');
    assert.equal(!refused.ok && refused.refusal, 'path_outside_scope');
    assert.match(s.manager.stoppedReason(handle.runtimeRoomId) ?? '', /path_outside_scope/);
    const next = s.manager.checkWrite(handle, 'docs/new.md');
    assert.equal(!next.ok && next.refusal, 'build_stopped');
  });

  it('stops the build at a write into git metadata', async () => {
    const s = setup();
    const handle = await prepared(s);
    const refused = s.manager.checkWrite(handle, '.git/hooks/pre-commit');
    assert.equal(!refused.ok && refused.refusal, 'path_in_git_metadata');
    const inspection = await s.manager.inspect(handle);
    assert.equal(!inspection.ok && inspection.refusal, 'build_stopped');
  });
});

describe('build-worktree · removal and the binding source', () => {
  it('removes the worktree for its writer only, leaves nothing, and frees the runtime room', async () => {
    const s = setup();
    const ids = room(s);
    const scope = scopeFor(s.source.base);
    const first = await s.manager.prepare({ ...ids, scope });
    assert.ok(first.ok);
    const removed = await s.manager.remove(first.value);
    assert.ok(removed.ok);
    assert.deepEqual(entries(s.parent), []);
    const stale = await s.manager.inspect(first.value);
    assert.equal(!stale.ok && stale.refusal, 'not_writer', 'the old handle names nothing now');
    const second = await s.manager.prepare({ ...ids, executionId: uuid(), scope });
    assert.ok(second.ok, 'the freed room can have a new worktree');
  });

  it('takes the room worker\'s isBound as the binding source', async () => {
    const runtime = new RoomRuntime({ newId: uuid });
    const worker = new GatewayRoomWorker({ rooms: runtime });
    const minted = worker.handleRoom({ kind: 'mint', requestId: uuid(), lifecycleRoomId: uuid() });
    assert.ok(minted);
    const s = setup({ deps: { isBound: (lifecycleRoomId, runtimeRoomId) => worker.isBound(lifecycleRoomId, runtimeRoomId) } });
    const request = { lifecycleRoomId: minted.lifecycleRoomId, runtimeRoomId: minted.runtimeRoomId, executionId: uuid(), scope: scopeFor(s.source.base) };
    const unbound = await s.manager.prepare(request);
    assert.equal(!unbound.ok && unbound.refusal, 'room_not_bound', 'minted but not bound');
    assert.equal(worker.roomBound(minted.lifecycleRoomId, minted.runtimeRoomId), true);
    const bound = await s.manager.prepare(request);
    assert.ok(bound.ok);
  });
});
