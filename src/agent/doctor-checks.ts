import type { NodeDoctorCheck } from './doctor.ts';
import {
  caddyDoctorCheck,
  dockerInfoDoctorCheck,
  dockerVersionDoctorCheck,
  resourcesDoctorCheck,
} from './host-checks.ts';
import { publicPortsDoctorCheck } from './ports.ts';

/**
 * The host checks an agent runs for `tug doctor --nodes`, in report order. A module exports each check it owns as a
 * `NodeDoctorCheck`; list it here, and `src/doctor-checks.test.ts` fails until you do.
 */
export const nodeChecks: readonly NodeDoctorCheck[] = [
  dockerInfoDoctorCheck,
  dockerVersionDoctorCheck,
  caddyDoctorCheck,
  publicPortsDoctorCheck,
  resourcesDoctorCheck,
];
