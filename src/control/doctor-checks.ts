import { controlDoctorChecks as sqlite } from '../db/db.ts';
import { controlDoctorChecks as docker } from '../docker-api.ts';
import type { ControlDoctorCheck } from '../doctor.ts';
import { controlDoctorChecks as resources } from '../host-resources.ts';
import { controlDoctorChecks as nodes } from './diagnostics.ts';
import { controlDoctorChecks as ingress } from './ingress-status.ts';
import { controlDoctorChecks as ingressPorts } from './port-probe.ts';
import { controlDoctorChecks as masterKey } from './secrets.ts';
import { controlDoctorChecks as certificates } from './tls-server.ts';

/**
 * The checks control runs for `GET /api/v1/diagnostics`, in report order. Each module defines its own checks as
 * `controlDoctorChecks`; add a module's list here, and `doctor-checks.test.ts` fails until you do.
 */
export const controlChecks: readonly ControlDoctorCheck[] = [
  ...sqlite,
  ...certificates,
  ...nodes,
  ...masterKey,
  ...docker,
  ...ingress,
  ...ingressPorts,
  ...resources,
];
