import { certificatesDoctorCheck } from './tls-server.ts';
import { nodesDoctorCheck } from './diagnostics.ts';
import type { ControlDoctorCheck } from './doctor.ts';
import { dockerDoctorCheck, resourcesDoctorCheck, sqliteDoctorCheck } from './host-checks.ts';
import { ingressDoctorCheck, ingressPortsDoctorCheck } from './ingress-status.ts';
import { masterKeyDoctorCheck } from './secrets.ts';

/**
 * The checks control runs for `GET /api/v1/diagnostics`, in report order. A module exports each check it owns as a
 * `ControlDoctorCheck`; list it here, and `src/doctor-checks.test.ts` fails until you do.
 */
export const controlChecks: readonly ControlDoctorCheck[] = [
  sqliteDoctorCheck,
  certificatesDoctorCheck,
  nodesDoctorCheck,
  masterKeyDoctorCheck,
  dockerDoctorCheck,
  ingressDoctorCheck,
  ingressPortsDoctorCheck,
  resourcesDoctorCheck,
];
