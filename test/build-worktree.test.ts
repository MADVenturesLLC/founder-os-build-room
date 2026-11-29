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
 *     two calls at once; an existing directory is neither reused nor touched;
 *   - a base commit the source does not have, a submodule, a non-SHA-1
 *     repository and attributes that change file bytes at checkout leave no
 *     worktree behind;
 *   - every later call needs the writer's execution id, fencing token and
 *     directory;
 *   - the inspection lists every change, committed or on disk, and stops the
 *     build at any change outside the scope (an edit, a deletion, a mode
 *     change, a retargeted link, an untracked build output, a committed
 *     change reverted on disk), at a head that does not descend from the base,
 *     and at a `.git` that is not the clone's directory; once stopped, every
 *     write and inspection is refused;
 *   - a refused write stops the build;
 *   - the inspection runs none of the Builder's hooks, fsmonitor, pager or
 *     external diff;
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
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  readOnlyOptions,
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
function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT, ['-c', 'user.name=builder', '-c', 'user.email=builder@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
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

  it('reads the Builder\'s worktree with metadata named, hooks and fsmonitor off, no pager and no transport', () => {
    const options = readOnlyOptions('/w');
    for (const option of ['--no-pager', '--git-dir=/w/.git', '--work-tree=/w', 'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'protocol.allow=never', 'safe.directory=/w']) {
      assert.ok(options.includes(option), option);
    }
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

  it('follows no link and does not loop on a link to a directory', async () => {
    const s = setup();
    const handle = await prepared(s);
    symlinkSync('..', join(handle.directory, 'docs', 'up'));
    symlinkSync('/etc/passwd', join(handle.directory, 'docs', 'passwd'));
    const result = await s.manager.inspect(handle);
    assert.ok(result.ok);
    assert.deepEqual(result.value.changed, ['docs/passwd', 'docs/up']);
  });

  it('stops the build at a head that does not descend from the base', async () => {
    const s = setup();
    const handle = await prepared(s);
    git(handle.directory, 'checkout', '--quiet', '--orphan', 'elsewhere');
    git(handle.directory, 'commit', '--quiet', '-m', 'unrelated');
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'history_rewritten');
    assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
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
    for (const [key, value] of [['core.fsmonitor', script], ['core.pager', script], ['diff.external', script], ['core.hooksPath', hooks], ['pager.diff-tree', script], ['core.sshCommand', script]] as const) {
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
