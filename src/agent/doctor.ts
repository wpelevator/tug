import type { DockerApi } from '../docker-api.ts';
import type { DoctorCheck } from '../doctor.ts';
import { errMessage } from '../errors.ts';
import type { DiagnosticCheck } from '../protocol.ts';

/** A host check an agent runs for `tug doctor --nodes`, reported in the command result as a `DiagnosticCheck`. */
export type NodeCheckResult = Omit<DiagnosticCheck, 'name'>;
export interface NodeDoctorContext {
  docker: DockerApi;
  stateDir: string;
}
export type NodeDoctorCheck = DoctorCheck<NodeDoctorContext, NodeCheckResult>;

/** Check output is capped so a noisy check cannot bloat the command result. */
export const CHECK_OUTPUT_LIMIT = 4000;

/** The failure entry for a node check. */
export const nodeCheckFailed = (error: unknown): NodeCheckResult => ({
  ok: false,
  error: errMessage(error).slice(-CHECK_OUTPUT_LIMIT),
});
