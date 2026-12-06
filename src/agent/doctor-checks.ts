import { nodeDoctorChecks as docker } from '../docker-api.ts';
import type { NodeDoctorCheck } from '../doctor.ts';
import { nodeDoctorChecks as resources } from '../host-resources.ts';
import { nodeDoctorChecks as ingress } from '../ingress.ts';
import { nodeDoctorChecks as ports } from './ports.ts';

/**
 * The host checks an agent runs for `tug doctor --nodes`, in report order. Each module defines its own checks as
 * `nodeDoctorChecks`; add a module's list here, and `doctor-checks.test.ts` fails until you do.
 */
export const nodeChecks: readonly NodeDoctorCheck[] = [
  ...docker,
  ...ingress,
  ...ports,
  ...resources,
];
