import type { Db } from './db/driver.ts';
import type { DockerApi } from './docker-api.ts';
import type { Credential, Pki } from './pki.ts';
import type { DiagnosticCheck } from './protocol.ts';
import { errMessage } from './errors.ts';

/**
 * One `tug doctor` check, defined by the module that owns what it checks. A module exports its checks as
 * `localDoctorChecks`, `controlDoctorChecks`, `nodeDoctorChecks` or `connectionDoctorChecks`, and the ordered list for
 * each side (`src/cli/doctor-checks.ts`, `src/control/doctor-checks.ts`, `src/agent/doctor-checks.ts`) includes them,
 * which `doctor-checks.test.ts` enforces. The doctor command and the diagnostics route only run a list.
 */
export interface DoctorCheck<Context, Result> {
  name: string;
  /** Whether the check applies here; one that does not is left out of the report. Defaults to always. */
  applies?: (ctx: Context) => boolean | Promise<boolean>;
  /** The result; a throw is reported as a failed check with the error's message. */
  run: (ctx: Context) => Promise<Result>;
}

/**
 * Runs `checks` in their order and returns one entry per applicable check, also in that order. A check that throws is
 * reported through `failed`, so one broken check never hides the others. `concurrent` starts them all at once, for
 * checks that wait on the network.
 */
export async function runDoctorChecks<Context, Result extends object>(
  checks: readonly DoctorCheck<Context, Result>[],
  ctx: Context,
  failed: (error: unknown) => Result,
  options: { concurrent?: boolean } = {},
): Promise<({ name: string } & Result)[]> {
  const runOne = async (check: DoctorCheck<Context, Result>) => {
    try {
      if (check.applies && !(await check.applies(ctx))) return null;
      return { name: check.name, ...(await check.run(ctx)) };
    } catch (e) {
      return { name: check.name, ...failed(e) };
    }
  };
  const results: (({ name: string } & Result) | null)[] = [];
  if (options.concurrent) results.push(...(await Promise.all(checks.map(runOne))));
  else for (const check of checks) results.push(await runOne(check));
  return results.filter((r): r is { name: string } & Result => r !== null);
}

/** A check on the machine running the CLI, printed under "This machine". */
export interface LocalCheckResult {
  ok: boolean;
  output?: string;
  error?: string;
  skipped?: string;
}
export interface LocalDoctorContext {
  /** Runs a command on this machine and returns its stdout. */
  capture: (cmd: string, args: string[]) => Promise<string>;
  credential?: Credential;
  /** Where connections to control go, when it differs from the credential's URL. */
  controlUrl?: string;
}
export type LocalDoctorCheck = DoctorCheck<LocalDoctorContext, LocalCheckResult>;

/**
 * Explains why the CLI could not read control's diagnostics: a check for the "This machine" list, or null when the
 * error is not this module's to explain. The doctor command fails with the error when none explains it.
 */
export interface ConnectionDoctorCheck {
  name: string;
  explain: (error: unknown, ctx: LocalDoctorContext) => Promise<LocalCheckResult | null>;
}

/**
 * The first explanation of `error` from `checks`, as a named local check. Throws `error` when no check explains it,
 * since an unexplained failure to reach control is not a diagnosis.
 */
export async function explainConnectionError(
  checks: readonly ConnectionDoctorCheck[],
  error: unknown,
  ctx: LocalDoctorContext,
): Promise<{ name: string } & LocalCheckResult> {
  for (const check of checks) {
    const result = await check.explain(error, ctx);
    if (result) return { name: check.name, ...result };
  }
  throw error;
}

/** What a TCP connect to a port returned. `open`: accepted. `timeout`: no answer. `refused`: actively rejected. `unreachable`: no route or host prohibited. */
export type PortState = 'open' | 'timeout' | 'refused' | 'unreachable';
export type PortProbe = (host: string, port: number, timeoutMs: number) => Promise<PortState>;

/** A check control runs for `GET /api/v1/diagnostics`; its fields are merged into the check entry the CLI and TUI read. */
export interface ControlCheckResult {
  ok: boolean;
  [field: string]: unknown;
}
export interface ControlDoctorContext {
  db: Db;
  pki: Pki;
  dataDir: string;
  docker: DockerApi;
  masterKeyConfigured: boolean;
  /** Seconds without a report after which a node counts as stale (`TUG_STALE_SECONDS`). */
  staleSeconds: number;
  probePort: PortProbe;
}
export type ControlDoctorCheck = DoctorCheck<ControlDoctorContext, ControlCheckResult>;

/** A host check an agent runs for `tug doctor --nodes`, reported in the command result as a `DiagnosticCheck`. */
export type NodeCheckResult = Omit<DiagnosticCheck, 'name'>;
export interface NodeDoctorContext {
  docker: DockerApi;
  stateDir: string;
}
export type NodeDoctorCheck = DoctorCheck<NodeDoctorContext, NodeCheckResult>;

/** Control and agent output is capped so a noisy check cannot bloat the report. */
export const CHECK_OUTPUT_LIMIT = 4000;

/** The failure entry for a control check. */
export const controlCheckFailed = (error: unknown): ControlCheckResult => ({
  ok: false,
  error: errMessage(error),
});
/** The failure entry for a node check. */
export const nodeCheckFailed = (error: unknown): NodeCheckResult => ({
  ok: false,
  error: errMessage(error).slice(-CHECK_OUTPUT_LIMIT),
});
/** The failure entry for a local check. */
export const localCheckFailed = (error: unknown): LocalCheckResult => ({
  ok: false,
  error: errMessage(error),
});
