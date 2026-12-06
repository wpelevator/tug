import net from 'node:net';
import type { NodeRow } from '../db/db.ts';
import type { ControlDoctorCheck, PortProbe, PortState } from '../doctor.ts';
import { isPublicAddress } from '../node-address.ts';
import { nodeStatus } from './diagnostics.ts';
import { hasIngressNodes } from './ingress-status.ts';

/**
 * Opens a TCP connection and closes it at once, sending nothing. A host firewall that drops packets shows as
 * `timeout`; one that rejects them shows as `refused` or `unreachable` (firewalld answers `host-prohibited`).
 */
export const probeTcpPort: PortProbe = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (state: PortState) => {
      socket.destroy();
      resolve(state);
    };
    socket.setTimeout(timeoutMs, () => done('timeout'));
    socket.once('connect', () => done('open'));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      done(error.code === 'ECONNREFUSED' ? 'refused' : 'unreachable'),
    );
  });

/** Ports the managed Caddy listens on, in the order they are reported. */
export const INGRESS_PORTS = [80, 443] as const;

const FIREWALL_REMEDY =
  'allow 80/tcp and 443/tcp on the host firewall (ufw: `ufw allow 80,443/tcp`; firewalld: `firewall-cmd --permanent --add-service=http --add-service=https && firewall-cmd --reload`) and in any provider firewall; tug never changes firewalls';

/** One sentence per closed port: which port, the likely cause and the remedy. */
export function describeClosedPort(
  node: string,
  address: string,
  port: number,
  state: Exclude<PortState, 'open'>,
): string {
  const where = `port ${port} on ingress node ${node} (${address})`;
  if (state === 'refused')
    return `${where} refused the connection: nothing listens there (the managed Caddy is not running; run tug ingress logs ${node}) or a host firewall rejects it; ${FIREWALL_REMEDY}`;
  if (state === 'unreachable')
    return `${where} is unreachable: a host firewall (firewalld rejects with host-prohibited) or a provider firewall is likely blocking it; ${FIREWALL_REMEDY}`;
  return `${where} did not answer: a host firewall (ufw drops packets by default) or a provider firewall is likely blocking it; ${FIREWALL_REMEDY}`;
}

/** How long `doctor` waits for a TCP connect to an ingress node's port 80 or 443 before calling it unanswered. */
const PORT_PROBE_TIMEOUT_MS = 3000;

/**
 * `ingress_ports`: opens a TCP connection from control to ports 80 and 443 on each online ingress node's address.
 * This tests the path from control, which is the node's inter-node address and may be private, so it finds host
 * firewalls but not a provider firewall that only filters the public address. It sends no data and changes nothing.
 */
export const controlDoctorChecks: ControlDoctorCheck[] = [
  {
    name: 'ingress_ports',
    applies: ({ db }) => hasIngressNodes(db),
    run: async ({ db, staleSeconds, probePort }) => {
      const rows = db.all<NodeRow>(
        'SELECT * FROM nodes WHERE ingress=1 AND disabled_at IS NULL ORDER BY name',
      );
      const problems: string[] = [];
      const warnings: string[] = [];
      const nodes = await Promise.all(
        rows.map(async (n) => {
          if (!n.address) {
            warnings.push(
              `${n.name}: no address is set, so ports 80 and 443 were not probed; set one with tug node address ${n.name} --to <address>`,
            );
            return { name: n.name, probed: false };
          }
          if (nodeStatus(n, Date.now(), staleSeconds) !== 'online') {
            warnings.push(`${n.name}: not reporting, so ports 80 and 443 were not probed`);
            return { name: n.name, address: n.address, probed: false };
          }
          const ports = await Promise.all(
            INGRESS_PORTS.map(async (port) => ({
              port,
              state: await probePort(n.address!, port, PORT_PROBE_TIMEOUT_MS),
            })),
          );
          for (const { port, state } of ports)
            if (state !== 'open')
              problems.push(describeClosedPort(n.name, n.address!, port, state));
          return {
            name: n.name,
            address: n.address,
            scope: isPublicAddress(n.address) ? 'public' : 'private',
            probed: true,
            ports,
          };
        }),
      );
      const probed = nodes.filter((n) => n.probed).map((n) => n.name);
      return {
        ok: problems.length === 0,
        nodes,
        ...(!problems.length &&
          probed.length && { output: `80, 443 open on ${probed.join(', ')}` }),
        ...(problems.length && { error: problems.join('; ') }),
        ...(warnings.length && { warnings }),
      };
    },
  },
];
