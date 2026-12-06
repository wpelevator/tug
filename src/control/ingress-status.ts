import type { Db, NodeRow } from '../db/db.ts';
import type { ControlDoctorCheck } from '../doctor.ts';
import type { IngressHostTls } from '../protocol.ts';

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
export const controlDoctorChecks: ControlDoctorCheck[] = [
  {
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
  },
];
