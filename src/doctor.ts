/**
 * One `tug doctor` check. Each role defines what its checks receive and return (`src/cli/doctor.ts`,
 * `src/control/doctor.ts`, `src/agent/doctor.ts`), the module that owns what a check looks at exports it, and the
 * role's `doctor-checks.ts` lists the checks in report order. This module imports nothing, so any module can use it
 * without joining an import cycle.
 */
export interface DoctorCheck<Context, Result> {
  name: string;
  /** Whether the check applies here; one that does not is left out of the report. Defaults to always. */
  applies?: (ctx: Context) => boolean | Promise<boolean>;
  /** The result; a throw is reported as a failed check through the runner's `failed`. */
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
