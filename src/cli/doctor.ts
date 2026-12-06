import type { DoctorCheck } from '../doctor.ts';
import { errMessage } from '../errors.ts';
import type { Credential } from '../pki.ts';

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
 * error is not this check's to explain.
 */
export interface ConnectionDoctorCheck {
  name: string;
  explain: (error: unknown, ctx: LocalDoctorContext) => Promise<LocalCheckResult | null>;
}

/** The failure entry for a local check. */
export const localCheckFailed = (error: unknown): LocalCheckResult => ({
  ok: false,
  error: errMessage(error),
});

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
