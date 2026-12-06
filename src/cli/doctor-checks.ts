import { dockerDoctorCheck } from './build.ts';
import type { ConnectionDoctorCheck, LocalDoctorCheck } from './doctor.ts';
import { nodeDoctorCheck } from './runtime.ts';
import {
  controlConnectionDoctorCheck,
  controlServerCertDoctorCheck,
  keyExchangeDoctorCheck,
} from './tls-checks.ts';

/**
 * The checks `tug doctor` runs on this machine, in report order. A module exports each check it owns as a
 * `LocalDoctorCheck`; list it here, and `src/doctor-checks.test.ts` fails until you do.
 */
export const localChecks: readonly LocalDoctorCheck[] = [
  nodeDoctorCheck,
  dockerDoctorCheck,
  keyExchangeDoctorCheck,
];

/** The checks that can explain a failed diagnostics request (`ConnectionDoctorCheck`), asked in this order. */
export const connectionChecks: readonly ConnectionDoctorCheck[] = [
  controlConnectionDoctorCheck,
  controlServerCertDoctorCheck,
];
