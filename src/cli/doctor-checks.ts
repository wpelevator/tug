import type { ConnectionDoctorCheck, LocalDoctorCheck } from '../doctor.ts';
import {
  connectionDoctorChecks as tlsConnection,
  localDoctorChecks as keyExchange,
} from '../pki.ts';
import { localDoctorChecks as docker } from './build.ts';
import { localDoctorChecks as node } from './runtime.ts';

/**
 * The checks `tug doctor` runs on this machine, in report order. Each module defines its own checks as
 * `localDoctorChecks`; add a module's list here, and `doctor-checks.test.ts` fails until you do.
 */
export const localChecks: readonly LocalDoctorCheck[] = [...node, ...docker, ...keyExchange];

/** The modules that can explain a failed diagnostics request, asked in this order (`connectionDoctorChecks`). */
export const connectionChecks: readonly ConnectionDoctorCheck[] = [...tlsConnection];
