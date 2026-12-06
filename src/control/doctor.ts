import type { Db } from '../db/driver.ts';
import type { DockerApi } from '../docker-api.ts';
import type { DoctorCheck } from '../doctor.ts';
import { errMessage } from '../errors.ts';
import type { Pki } from '../pki.ts';
import type { PortProbe } from './port-probe.ts';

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

/** The failure entry for a control check. */
export const controlCheckFailed = (error: unknown): ControlCheckResult => ({
  ok: false,
  error: errMessage(error),
});
