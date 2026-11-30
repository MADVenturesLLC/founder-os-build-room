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
 *     `inScope` and that policy agree on a line terminator under a scope path;
 *   - the worktree holds the base's files and nothing else, no `.git` among
 *     them, and is no git repository; the Gateway's repository beside it is a
 *     fresh clone at the base commit, on `buildroom-run`, with no remote and no
 *     credential, URL or include setting; both directories are mode 0700;
 *   - nothing is made for an invalid request, a scope not made from an
 *     approved plan, another repository, an unbound room, a parent in, equal
 *     to or above the Gateway's directory or checkout (by real path), a
 *     source carrying a user name or password, not HTTPS to github.com nor a
 *     local file, a local source in the Gateway's checkout, or a local source
 *     whose path is not valid percent-encoding (refused, never thrown);
 *   - one worktree per runtime room, execution and lifecycle room, even for
 *     two calls at once, for the same room or for two rooms; a worktree or a
 *     repository directory that already exists is neither reused nor touched;
 *   - a base commit the source does not have, a submodule, and attributes
 *     that change file bytes at checkout leave nothing behind (the SHA-1
 *     object-format check is defence in depth that no test reaches: fetching
 *     from a repository of another format into the SHA-1 clone fails first);
 *   - every later call needs the writer's execution id, worktree identity,
 *     fencing token and directory; an execution holds one worktree, once, and
 *     an earlier worktree's identity names nothing in a later one;
 *   - the inspection lists every change in the worktree, an empty directory
 *     included, and stops the build at any outside the scope: an edit, a
 *     deletion, a mode change, a retargeted link, an untracked build output,
 *     an empty directory, a name whose only difference is a leading byte order
 *     mark, and a repository the Builder makes, at the top or under a scope
 *     path, empty or not; once stopped, every write and inspection is
 *     refused;
 *   - the inspection runs no git, and nothing the Builder plants runs (with a
 *     control: the Builder's own git runs it);
 *   - it follows no link, does not loop on a link to a directory, and does not
 *     open a FIFO already in the worktree; it stops the build when the
 *     worktree directory is not the one made. The guards against a file or
 *     directory swapped while the walk runs (the descriptor and real-path
 *     checks) are race guards no fixture triggers;
 *   - each budget (entries, path bytes, bytes read) stops the build when one
 *     file more (docs/n: one entry, six path bytes, one byte) takes a worktree
 *     past it, with controls: the base itself, at exactly the budget, passes,
 *     and the default budgets admit the same worktree;
 *   - asked while a Builder process may write, the inspection refuses before
 *     comparing anything (a change the comparison would stop the build at
 *     stops nothing), and it stops the build when the answer after the read
 *     is not yes; no write and no removal is allowed while it runs;
 *   - a refused write stops the build;
 *   - removing a worktree takes its writer, runs only while no Builder process
 *     can write (asked otherwise, it removes nothing and stops nothing),
 *     removes the worktree and its repository, a directory its owner cannot
 *     write included, and frees the runtime room; giving a directory its
 *     access back adds only its owner's bits, never the group's or others',
 *     and follows no link, at the top or below; the room worker's `isBound`
 *     can be the binding source. The repair's descriptor use guards against a
 *     directory swapped for a link between its check and its change, a race
 *     no fixture triggers;
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  INSPECTION_LIMITS,
  REPOSITORY_SUFFIX,
  RUN_BRANCH,
  blobId,
  restoreOwnerAccess,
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
  it('is the base\'s files and nothing else, beside a repository of the Gateway\'s at the base commit with no remote or credential', async () => {
    const s = setup();
    const handle = await prepared(s);
    const repository = `${handle.directory}${REPOSITORY_SUFFIX}`;
    assert.equal(handle.directory, join(s.parent, handle.runtimeRoomId));
    assert.deepEqual(entries(s.parent), [handle.runtimeRoomId, `${handle.runtimeRoomId}${REPOSITORY_SUFFIX}`]);
    assert.deepEqual(entries(handle.directory), ['README.md', 'docs', 'link', 'src', 'tools'], 'no .git among them');
    assert.equal(statSync(handle.directory).mode & 0o777, 0o700);
    assert.equal(statSync(repository).mode & 0o777, 0o700);
    // The worktree is no git repository: git finds none there, looking no higher than the parent.
    assert.throws(() =>
      execFileSync(GIT, ['rev-parse', '--git-dir'], {
        cwd: handle.directory,
        stdio: 'pipe',
        env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: s.parent },
      }),
    );
    assert.equal(git(s.root, `--git-dir=${repository}`, 'rev-parse', 'HEAD'), s.source.base);
    assert.equal(git(s.root, `--git-dir=${repository}`, 'symbolic-ref', 'HEAD'), `refs/heads/${RUN_BRANCH}`);
    assert.equal(git(s.root, `--git-dir=${repository}`, 'remote'), '');
    const settings = git(s.root, `--git-dir=${repository}`, 'config', '--local', '--name-only', '--list').split('\n');
    assert.deepEqual(settings.filter((name) => /^(remote|credential|url|include)/i.test(name)), []);
    assert.equal(handle.fencingToken, 1);
    assert.match(handle.worktreeId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(handle.baseSha, s.source.base);
    const inspection = await s.manager.inspect(handle);
    assert.ok(inspection.ok);
    assert.deepEqual(inspection.value, { changed: [] });
  });

  it('hashes a blob as git does', () => {
    const dir = temporary();
    writeFileSync(join(dir, 'f'), 'readme\n');
    assert.equal(blobId(Buffer.from('readme\n')), git(dir, 'hash-object', 'f'));
  });

  it('will not run without a binding source and a quiescence source, and takes only lower budgets', () => {
    const config = { worktreeParent: '/w', gatewayDirectory: '/g', gatewayCheckout: '/c', targetRepository: TARGET };
    assert.throws(() => new BuildWorktreeManager(config, { writersStopped: () => true } as unknown as BuildWorktreeDeps), /isBound/);
    assert.throws(() => new BuildWorktreeManager(config, { isBound: () => true } as unknown as BuildWorktreeDeps), /writersStopped/);
    for (const diskEntries of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => new BuildWorktreeManager(config, { isBound: () => true, writersStopped: () => true, limits: { diskEntries } }), /limits\.diskEntries/);
    }
    assert.deepEqual(INSPECTION_LIMITS, { diskEntries: 1_000_000, pathBytes: 128 * 1024 * 1024, diskBytes: 8 * 1024 * 1024 * 1024 });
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
      () => 'file:///tmp/%E0%A4%A',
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
    assert.deepEqual(entries(s.parent), [ids.runtimeRoomId, `${ids.runtimeRoomId}${REPOSITORY_SUFFIX}`]);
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
    assert.deepEqual(entries(s.parent), [a.runtimeRoomId, c.runtimeRoomId].flatMap((id) => [id, `${id}${REPOSITORY_SUFFIX}`]).sort());
  });

  it('neither reuses nor touches a worktree or a repository directory that already exists, as after a restart', async () => {
    for (const leftover of ['', REPOSITORY_SUFFIX]) {
      const s = setup();
      const ids = room(s);
      const name = `${ids.runtimeRoomId}${leftover}`;
      mkdirSync(join(s.parent, name));
      writeFileSync(join(s.parent, name, 'left-from-before'), 'x');
      const result = await s.manager.prepare({ ...ids, scope: scopeFor(s.source.base) });
      assert.equal(!result.ok && result.refusal, 'worktree_exists', name);
      assert.deepEqual(entries(s.parent), [name], 'nothing else is left');
      assert.deepEqual(entries(join(s.parent, name)), ['left-from-before']);
    }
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
  it('lists in-scope changes, sorted', async () => {
    const s = setup();
    const handle = await prepared(s);
    writeFileSync(join(handle.directory, 'src', 'a.ts'), 'export const a = 3;\n');
    const one = await s.manager.inspect(handle);
    assert.ok(one.ok);
    assert.deepEqual(one.value.changed, ['src/a.ts']);
    writeFileSync(join(handle.directory, 'docs', 'new.md'), 'new\n');
    writeFileSync(join(handle.directory, 'docs', 'guide.md'), 'guide, edited\n');
    mkdirSync(join(handle.directory, 'docs', 'empty'));
    const after = await s.manager.inspect(handle);
    assert.ok(after.ok);
    assert.deepEqual(after.value, { changed: ['docs/empty', 'docs/guide.md', 'docs/new.md', 'src/a.ts'] });
  });

  const violations: [string, (dir: string) => void, (paths: readonly string[]) => void][] = [
    ['an edit outside the scope', (dir) => writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 9;\n'), (paths) => assert.deepEqual(paths, ['src/b.ts'])],
    ['a deletion outside the scope', (dir) => unlinkSync(join(dir, 'README.md')), (paths) => assert.deepEqual(paths, ['README.md'])],
    ['a mode change outside the scope', (dir) => chmodSync(join(dir, 'src', 'b.ts'), 0o755), (paths) => assert.deepEqual(paths, ['src/b.ts'])],
    ['an executable bit dropped outside the scope', (dir) => chmodSync(join(dir, 'tools', 'run.sh'), 0o644), (paths) => assert.deepEqual(paths, ['tools/run.sh'])],
    ['a retargeted link outside the scope', (dir) => { unlinkSync(join(dir, 'link')); symlinkSync('src/b.ts', join(dir, 'link')); }, (paths) => assert.deepEqual(paths, ['link'])],
    ['an untracked build output', (dir) => { mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true }); writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), ''); }, (paths) => assert.deepEqual(paths, ['node_modules', 'node_modules/x', 'node_modules/x/index.js'])],
    ['an empty directory outside the scope', (dir) => mkdirSync(join(dir, 'src', 'new')), (paths) => assert.deepEqual(paths, ['src/new'])],
    ['an empty .git directory at the top', (dir) => mkdirSync(join(dir, '.git')), (paths) => assert.deepEqual(paths, ['.git'])],
    ['an empty .git directory under a scope path', (dir) => mkdirSync(join(dir, 'docs', '.git')), (paths) => assert.deepEqual(paths, ['docs/.git'])],
    ['a name that differs from a scope path only by a leading byte order mark', (dir) => {
      mkdirSync(join(dir, '\uFEFFdocs'));
      writeFileSync(join(dir, '\uFEFFdocs', 'x.md'), 'x\n');
    }, (paths) => assert.deepEqual(paths, ['\uFEFFdocs', '\uFEFFdocs/x.md'])],
    ['a repository the Builder makes at the top', (dir) => git(dir, '-c', 'init.defaultBranch=main', 'init', '--quiet'), (paths) => {
      assert.ok(paths.includes('.git') && paths.includes('.git/HEAD'), paths.join(', '));
      assert.ok(paths.every((path) => path === '.git' || path.startsWith('.git/')), paths.join(', '));
    }],
    ['a repository the Builder makes under a scope path', (dir) => git(join(dir, 'docs'), '-c', 'init.defaultBranch=main', 'init', '--quiet'), (paths) => {
      assert.ok(paths.includes('docs/.git') && paths.includes('docs/.git/HEAD'), paths.join(', '));
      assert.ok(paths.every((path) => path === 'docs/.git' || path.startsWith('docs/.git/')), paths.join(', '));
    }],
  ];
  for (const [name, change, check] of violations) {
    it(`stops the build at ${name}, and refuses every write and inspection after`, async () => {
      const s = setup();
      const handle = await prepared(s);
      change(handle.directory);
      const result = await s.manager.inspect(handle);
      assert.equal(!result.ok && result.refusal, 'scope_violation');
      check(!result.ok ? (result.paths ?? []) : []);
      assert.match(s.manager.stoppedReason(handle.runtimeRoomId) ?? '', /^scope_violation/);
      const write = s.manager.checkWrite(handle, 'docs/ok.md');
      assert.equal(!write.ok && write.refusal, 'build_stopped');
      const again = await s.manager.inspect(handle);
      assert.equal(!again.ok && again.refusal, 'build_stopped');
    });
  }

  it('follows no link, does not loop on a link to a directory, and does not open a FIFO already there', async () => {
    const s = setup();
    const handle = await prepared(s);
    symlinkSync('..', join(handle.directory, 'docs', 'up'));
    symlinkSync('/etc/passwd', join(handle.directory, 'docs', 'passwd'));
    execFileSync('mkfifo', [join(handle.directory, 'docs', 'fifo')]);
    const result = await s.manager.inspect(handle);
    assert.ok(result.ok, result.ok ? '' : `${result.refusal}: ${result.detail}`);
    assert.deepEqual(result.value.changed, ['docs/fifo', 'docs/passwd', 'docs/up']);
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
    // A change the comparison stops the build at: if it ran, the build would stop.
    const planted = join(handle.directory, 'README.md');
    writeFileSync(planted, 'changed\n');
    for (const before of [false, 'throw'] as const) {
      answers = [before];
      const active = await s.manager.inspect(handle);
      assert.equal(!active.ok && active.refusal, 'writers_active', String(before));
      assert.equal(s.manager.stoppedReason(handle.runtimeRoomId), null, 'nothing was compared, so nothing is judged');
    }
    writeFileSync(planted, 'readme\n');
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
});

describe('build-worktree · the inspection runs no git', () => {
  it('runs no git, and nothing the Builder plants runs, where the Builder\'s own git runs it', async () => {
    const root = temporary();
    const calls = join(root, 'git-calls');
    const wrapper = join(root, 'git-wrapper.sh');
    writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> ${calls}\nexec ${GIT} "$@"\n`);
    chmodSync(wrapper, 0o755);
    const s = setup({ deps: { gitPath: wrapper } });
    const handle = await prepared(s);
    const before = readFileSync(calls, 'utf8');
    assert.ok(before.length > 0, 'the clone ran git through the wrapper');
    const marker = join(s.root, 'ran');
    const script = join(s.root, 'hostile.sh');
    writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\n`);
    chmodSync(script, 0o755);
    const dir = handle.directory;
    git(dir, '-c', 'init.defaultBranch=main', 'init', '--quiet');
    for (const [key, value] of [['core.fsmonitor', script], ['core.pager', script], ['diff.external', script], ['core.sshCommand', script]] as const) {
      git(dir, 'config', '--local', key, value);
    }
    writeFileSync(join(dir, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\necho hook >> ${marker}\n`);
    chmodSync(join(dir, '.git', 'hooks', 'post-index-change'), 0o755);
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'scope_violation', 'the repository the Builder made is outside every scope');
    assert.equal(readFileSync(calls, 'utf8'), before, 'the inspection ran no git');
    assert.equal(existsSync(marker), false, 'nothing the Builder planted ran');
    // CONTROL: what was planted is live. The Builder's own git runs it.
    git(dir, 'status', '--porcelain');
    assert.equal(existsSync(marker), true, 'git status ran a planted command');
  });
});

describe('build-worktree · every budget is counted as the walk goes', () => {
  // The base fixture: nine entries (README.md, src, docs, tools, link, src/a.ts,
  // src/b.ts, docs/guide.md, tools/run.sh), 66 bytes of paths, and 81 bytes of
  // files and link targets (7 + 20 + 20 + 6 + 19 + 9).
  const atBase: [string, { diskEntries?: number; pathBytes?: number; diskBytes?: number }][] = [
    ['entries', { diskEntries: 9 }],
    ['path bytes', { pathBytes: 66 }],
    ['bytes read', { diskBytes: 81 }],
  ];
  for (const [name, limits] of atBase) {
    it(`stops the build one past the ${name} budget, where the base at exactly the budget passes and the default admits the same worktree`, async () => {
      for (const [s, expected] of [[setup({ deps: { limits } }), 'inspection_failed'], [setup(), 'ok']] as const) {
        const handle = await prepared(s);
        const clean = await s.manager.inspect(handle);
        assert.ok(clean.ok, 'the base itself is within the budget');
        writeFileSync(join(handle.directory, 'docs', 'n'), 'n');
        const result = await s.manager.inspect(handle);
        assert.equal(result.ok ? 'ok' : result.refusal, expected, name);
        if (!result.ok) assert.ok(s.manager.stoppedReason(handle.runtimeRoomId));
      }
    });
  }

  it('charges a directory\'s names as they arrive, so a directory past the budget is not held whole', async () => {
    const s = setup({ deps: { limits: { diskEntries: 20 } } });
    const handle = await prepared(s);
    mkdirSync(join(handle.directory, 'docs', 'many'));
    for (let i = 0; i < 500; i += 1) writeFileSync(join(handle.directory, 'docs', 'many', `f${String(i)}`), '');
    const result = await s.manager.inspect(handle);
    assert.equal(!result.ok && result.refusal, 'inspection_failed');
    assert.match(!result.ok ? result.detail : '', /more than 20 entries/);
  });

  it('refuses a base larger than the budget, leaving nothing behind', async () => {
    const s = setup({ deps: { limits: { diskEntries: 8 } } });
    const result = await s.manager.prepare({ ...room(s), scope: scopeFor(s.source.base) });
    assert.equal(!result.ok && result.refusal, 'clone_failed');
    assert.deepEqual(entries(s.parent), []);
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

  it('removes nothing while a Builder process may write, and stops nothing', async () => {
    let quiet = false;
    const s = setup({ deps: { writersStopped: () => quiet } });
    const handle = await prepared(s);
    const refused = await s.manager.remove(handle);
    assert.equal(!refused.ok && refused.refusal, 'writers_active');
    assert.deepEqual(entries(s.parent), [handle.runtimeRoomId, `${handle.runtimeRoomId}${REPOSITORY_SUFFIX}`]);
    assert.equal(s.manager.stoppedReason(handle.runtimeRoomId), null);
    quiet = true;
    assert.ok((await s.manager.remove(handle)).ok);
    assert.deepEqual(entries(s.parent), []);
  });

  it('removes a directory its owner cannot write, leaving nothing', async () => {
    const s = setup();
    const handle = await prepared(s);
    mkdirSync(join(handle.directory, 'docs', 'locked'));
    writeFileSync(join(handle.directory, 'docs', 'locked', 'f'), 'x');
    chmodSync(join(handle.directory, 'docs', 'locked'), 0o500);
    const removed = await s.manager.remove(handle);
    assert.ok(removed.ok, removed.ok ? '' : `${removed.refusal}: ${removed.detail}`);
    assert.deepEqual(entries(s.parent), []);
  });

  it('gives a directory back only its owner\'s bits, and follows no link', async () => {
    const root = temporary();
    const tree = join(root, 'tree');
    const outside = join(root, 'outside');
    mkdirSync(join(tree, 'a', 'deep'), { recursive: true });
    mkdirSync(join(tree, 'b'));
    mkdirSync(join(tree, 'c'));
    mkdirSync(outside);
    writeFileSync(join(tree, 'b', 'file'), 'x');
    chmodSync(join(tree, 'b', 'file'), 0o444);
    symlinkSync(outside, join(tree, 'link'));
    symlinkSync(outside, join(root, 'top-link'));
    chmodSync(join(tree, 'a', 'deep'), 0o500);
    chmodSync(join(tree, 'a'), 0o500);
    chmodSync(join(tree, 'b'), 0o550);
    chmodSync(join(tree, 'c'), 0o505);
    chmodSync(outside, 0o500);
    await restoreOwnerAccess(join(root, 'top-link'));
    assert.equal(statSync(outside).mode & 0o7777, 0o500, 'a link given as the top is not followed');
    await restoreOwnerAccess(tree);
    const mode = (path: string) => statSync(path).mode & 0o7777;
    assert.equal(mode(join(tree, 'a')), 0o700);
    assert.equal(mode(join(tree, 'a', 'deep')), 0o700);
    assert.equal(mode(join(tree, 'b')), 0o750);
    assert.equal(mode(join(tree, 'c')), 0o705);
    assert.equal(mode(join(tree, 'b', 'file')), 0o444, 'a file is not touched');
    assert.equal(mode(outside), 0o500, 'a link is not followed');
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
