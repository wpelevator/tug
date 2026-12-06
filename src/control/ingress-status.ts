import type { Db, NodeRow } from '../db/db.ts';
import { isPublicAddress } from '../node-address.ts';
import type { IngressHostTls } from '../protocol.ts';
import { nodeStatus } from './diagnostics.ts';
import type { ControlDoctorCheck } from './doctor.ts';
import { INGRESS_PORTS, describeClosedPort } from './port-probe.ts';

/** How long a host may lack a certificate, pending or failing its first attempts, before `tug doctor` fails: DNS and port 80 can lag a new domain. */
const PENDING_TLS_GRACE_MS = 10 * 60_000;

/** Each enabled ingress node's last report of per-host TLS state; `tls` is absent for an agent that predates it. */
export function ingressTlsReport(db: Db) {
  return db
    .all<Pick<NodeRow, 'name' | 'ingress_status_json'>>(
      'SELECT name,ingress_status_json FROM nodes WHERE ingress=1 AND disabled_at IS NULL ORDER BY name',
    )
    .map((n) => {
      const status = n.ingress_status_json
        ? (JSON.parse(n.ingress_status_json) as {
            state?: string;
            reportedAt?: string;
            tls?: IngressHostTls[];
          })
        : undefined;
      return {
        node: n.name,
        state: status?.state ?? 'unreported',
        reportedAt: status?.reportedAt ?? null,
        tls: status?.tls ?? null,
      };
    });
}

/** Whether any node, enabled or not, is an ingress node; the ingress checks apply only then. */
export function hasIngressNodes(db: Db): boolean {
  return Boolean(db.get('SELECT 1 FROM nodes WHERE ingress=1 LIMIT 1'));
}

/** `ingress`: every ingress node serves, and no host has waited past the grace period for its certificate. */
export const ingressDoctorCheck: ControlDoctorCheck = {
  name: 'ingress',
  applies: ({ db }) => hasIngressNodes(db),
  run: async ({ db }) => {
    const ingressNodes = db.all<Pick<NodeRow, 'name' | 'ingress_status_json'>>(
      'SELECT name,ingress_status_json FROM nodes WHERE ingress=1',
    );
    const bad = ingressNodes
      .filter(
        (n) =>
          (n.ingress_status_json ? JSON.parse(n.ingress_status_json).state : 'unreported') !==
          'serving',
      )
      .map((n) => n.name);
    if (bad.length) throw new Error(`ingress nodes not serving: ${bad.join(', ')}`);
    // A host that never got a certificate leaves its site returning a TLS error while everything reads serving.
    const stuck = ingressTlsReport(db).flatMap(({ node, tls }) =>
      (tls ?? [])
        .filter(
          (c) => c.state !== 'issued' && Date.now() - Date.parse(c.since) > PENDING_TLS_GRACE_MS,
        )
        .map((c) => `${c.host} on ${node} (${c.state}${c.error ? `: ${c.error}` : ''})`),
    );
    if (stuck.length) throw new Error(`no certificate for: ${stuck.join('; ')}`);
    return { ok: true, nodes: ingressNodes.map((n) => n.name) };
  },
};

/** How long `doctor` waits for a TCP connect to an ingress node's port 80 or 443 before calling it unanswered. */
const PORT_PROBE_TIMEOUT_MS = 3000;

/**
 * `ingress_ports`: opens a TCP connection from control to ports 80 and 443 on each online ingress node's address.
 * This tests the path from control, which is the node's inter-node address and may be private, so it finds host
 * firewalls but not a provider firewall that only filters the public address. It sends no data and changes nothing.
 */
export const ingressPortsDoctorCheck: ControlDoctorCheck = {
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
          if (state !== 'open') problems.push(describeClosedPort(n.name, n.address!, port, state));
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
      ...(!problems.length && probed.length && { output: `80, 443 open on ${probed.join(', ')}` }),
      ...(problems.length && { error: problems.join('; ') }),
      ...(warnings.length && { warnings }),
    };
  },
};
