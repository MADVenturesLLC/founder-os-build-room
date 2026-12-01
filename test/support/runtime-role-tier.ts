/**
 * The runtime-role tier: which storage suites run with the application's data
 * access connected as `br_app_runtime` (PR 2b Tranche D; Founder decision of
 * 2026-10-04, D3).
 *
 * WHY A TIER. Every other storage suite connects the application as a
 * superuser or as the database owner, so none of them can discover that the
 * application needs a privilege `br_app_runtime` does not hold. After cutover
 * the application connects as that role and nothing else; a statement it
 * issues without a grant fails in production with `42501`. This tier runs the
 * application's real data-access code — the same stores, gateway surface,
 * leadership coordinator and HTTP server — over a genuine `br_app_runtime`
 * login on an owned instance migrated through the full canonical sequence, so
 * each missing grant fails here, in PostgreSQL's own words, naming the
 * privilege, before it can fail in production.
 *
 * The partition below is exhaustive on purpose: `runtime-role-tier.test.ts`
 * fails when a `*.storage.test` suite is in neither list, so adding a storage
 * suite forces a decision about which side it is on, and an exclusion carries
 * its reason in the open rather than in anyone's memory.
 *
 * Names are suite file names without the `.storage.test.js` suffix.
 */

/** Suites that run in the tier. Each one reaches the application only through `br_app_runtime`. */
export const RUNTIME_ROLE_SUITES: readonly string[] = [
  'control-plane-postgres',
  'gate-runs',
  'gateway-enroll-redeem',
  'gateway-heartbeat',
  'gateway-invariants',
  'gateway-lanes',
  'gateway-leadership',
  'gateway-online',
  'gateway-planner-pull',
  'gateway-projection',
  'gateway-retention',
  'gateway-session',
  'phase3-heartbeat-evidence',
  'phase3-run-events',
  'phase3-run-routes',
  'phase4-lifecycle',
  'phase4-run-harness',
  'runtime-role-boot',
];

/**
 * Storage suites that do NOT run in the tier, each with why. An excluded suite
 * is not an unexamined one: every reason names what the suite proves instead,
 * or why a database identity is not its subject.
 */
export const RUNTIME_ROLE_EXCLUDED: Readonly<Record<string, string>> = {
  'boot-no-ddl':
    'proves the boot issues no DDL by installing a superuser event trigger on its own owned instances; its boot children already connect as br_app_runtime in every run, whatever the mode, and the runtime login\'s other behaviour is runtime-role-boot\'s subject',
  'gateway-registry-immutability':
    'proves the schema\'s append-only and shape guarantees against a superuser connection on purpose, because the claim is that the table refuses the mutation whatever issues it; it builds no application object, so there is nothing for br_app_runtime to run, and the runtime login\'s own refusals are pinned by runtime-role-boot',
  'journal-append-atomicity':
    'its subject is the journal routine\'s atomicity; it already runs the append over a genuine br_app_runtime login on its own owned instance and drops the cluster-wide roles at teardown',
  'journal-authority':
    'the journal authority denial matrix: every row already executes over a genuine br_app_runtime login, and it creates and drops the cluster-wide roles itself',
  'journal-migration-nonsuperuser':
    'proves the canonical sequence applies for a plain non-superuser administrative login on three throwaway clusters; it never runs the application',
  'journal-store':
    'already builds the journal store on a genuine br_app_runtime login on its own owned instance, and manages the cluster-wide roles itself',
  'migration-0011-applier':
    'proves 0011\'s applier loan for a plain non-superuser administrative login, and its recorded-row CHECK by inserts as the superuser, on throwaway clusters of its own; it never runs the application',
  'journal-writer':
    'already builds the complete journal writer on a genuine br_app_runtime login on its own owned instance, including the decision path\'s lifecycle insert, and destroys that instance at teardown',
  'plan-decision':
    'already drives the plan decision end to end on a genuine br_app_runtime login on its own owned instance, the fenced HTTP route included, and destroys that instance at teardown',
  'plan-refusal-log':
    'already drives refused and accepted planner rounds and a recovered round on a genuine br_app_runtime login on its own owned instance, as planner-loop does; its subject is the refusal log line, and it destroys that instance at teardown',
  'plan-store':
    'already builds the plan store on a genuine br_app_runtime login on its own owned instance, including the T3 insert the plan is bound to, and destroys that instance at teardown',
  'planner-loop':
    'already drives the planner loop end to end on a genuine br_app_runtime login on its own owned instance — T2 with its journaled command, the round\'s command events, T3 with its plan and completion, and the Founder\'s cancel — and destroys that instance at teardown',
  'planner-reask':
    'already drives the planner loop\'s one corrective re-ask end to end on a genuine br_app_runtime login on its own owned instance, as planner-loop does — the failed attempt, the re-ask journaled with its reason, and the T3 it commits — and destroys that instance at teardown',
  'planner-recovery':
    'already drives planner-command recovery end to end on a genuine br_app_runtime login on its own owned instance — every reconciliation append and the T3 a recovered round commits — and destroys that instance at teardown',
  'room-runtime-phase1-c2':
    'uses no database: its storage suffix marks the proof-runtime gate (Bun worker over a supervised transport), not a data-access identity',
  'runtime-room-binding':
    'already drives the room binding end to end on a genuine br_app_runtime login on its own owned instance — the runtime_room.bound lifecycle row, the first Builder command and the binding record in one transaction, every refusal, the unique-index backstop and the real leader fence — and destroys that instance at teardown',
  't6-t7':
    'already drives T6 requests and the Founder\'s T7 acts end to end on a genuine br_app_runtime login on its own owned instance — the bound room, every request type and act, every refusal, the journal store\'s write-time check and the fenced HTTP routes — and destroys that instance at teardown',
  'schema-preflight':
    'builds role fixtures (forbidden attributes, memberships) and runs the audit against them; role management is its subject. Its schema cases and its passing control already connect as br_app_runtime in every run, and runtime-role-boot covers the audit on the real runtime login',
  'worker-supervisor.prereq-c':
    'uses no database: it proves the gateway-side worker supervisor over a private transport, under its own gate (npm run test:prereq-c)',
};

export interface SpecSummary {
  readonly tests: number;
  readonly pass: number;
  readonly fail: number;
  readonly cancelled: number;
  readonly skipped: number;
  readonly todo: number;
}

/** Remove ANSI colour sequences, which some CI environments force onto a non-terminal. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * Read the final counters of Node's `spec` reporter. Returns `undefined` when
 * ANY counter is missing, so a change in the reporter's format makes the tier
 * fail loudly instead of passing on a summary nobody could read.
 */
export function readSpecSummary(output: string): SpecSummary | undefined {
  const text = stripAnsi(output);
  const read = (name: string): number | undefined => {
    const matches = [...text.matchAll(new RegExp(`^ℹ ${name} (\\d+)\\s*$`, 'gm'))];
    const last = matches.at(-1);
    return last === undefined ? undefined : Number(last[1]);
  };
  const tests = read('tests');
  const pass = read('pass');
  const fail = read('fail');
  const cancelled = read('cancelled');
  const skipped = read('skipped');
  const todo = read('todo');
  if (
    tests === undefined ||
    pass === undefined ||
    fail === undefined ||
    cancelled === undefined ||
    skipped === undefined ||
    todo === undefined
  ) {
    return undefined;
  }
  return { tests, pass, fail, cancelled, skipped, todo };
}

/**
 * Why a finished run must NOT be reported as a pass, or `null` when it may be.
 * A tier that exercises the runtime role cannot succeed by skipping: a suite
 * that quietly skipped would report green for a run that proved nothing.
 */
export function tierVerdict(exitCode: number | null, summary: SpecSummary | undefined): string | null {
  if (summary === undefined) {
    return 'the test runner printed no readable summary, so the result cannot be trusted';
  }
  if (exitCode !== 0) return `the test runner exited ${String(exitCode)} (${summary.fail} failed, ${summary.cancelled} cancelled)`;
  if (summary.tests === 0) return 'no tests ran';
  if (summary.skipped > 0 || summary.todo > 0) {
    return `${summary.skipped} skipped and ${summary.todo} todo: the tier must run every test it names`;
  }
  if (summary.fail > 0 || summary.cancelled > 0) return `${summary.fail} failed, ${summary.cancelled} cancelled`;
  if (summary.pass !== summary.tests) return `${summary.pass} of ${summary.tests} passed`;
  return null;
}
