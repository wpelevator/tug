import fs from 'node:fs/promises';
import path from 'node:path';
import type { ContainerSummary } from '../docker-api.ts';
import type { NodeDoctorCheck } from '../doctor.ts';
import { CHECK_OUTPUT_LIMIT } from '../doctor.ts';
import { isPublicAddress } from '../node-address.ts';

export interface PublicListener {
  project: string;
  container: string;
  listen: string;
}

/** Containers of Tug projects (`projects`) that publish a port on all interfaces or on a public IP. */
export function publicListeners(
  containers: ContainerSummary[],
  projects: readonly string[],
): PublicListener[] {
  const out: PublicListener[] = [];
  for (const c of containers) {
    const project = c.Labels?.['tug.project'];
    if (!project || !projects.includes(project)) continue;
    for (const p of c.Ports || []) {
      if (!p.PublicPort || !p.IP || !isPublicAddress(p.IP)) continue;
      const host = p.IP.includes(':') ? `[${p.IP}]` : p.IP;
      out.push({
        project,
        container: (c.Names?.[0] || c.Id).replace(/^\//, ''),
        listen: `${host}:${p.PublicPort}->${p.PrivatePort}/${p.Type}`,
      });
    }
  }
  return out;
}

/** `ports.public`: a warning, not a failure, since an operator may publish on purpose with an explicit host IP. */
export const nodeDoctorChecks: NodeDoctorCheck[] = [
  {
    name: 'ports.public',
    run: async ({ docker, stateDir }) => {
      const projects = await fs
        .readdir(path.join(stateDir, 'projects'))
        .catch(() => [] as string[]);
      const containers = await docker.listContainers({ label: ['tug.project'] }, false);
      const listeners = publicListeners(containers, projects);
      const stdout = listeners.map((l) => `${l.project}\t${l.container}\t${l.listen}`).join('\n');
      return listeners.length
        ? {
            ok: true,
            stdout: stdout.slice(-CHECK_OUTPUT_LIMIT),
            warning: `${listeners.length} published port${listeners.length === 1 ? ' of Tug projects listens' : 's of Tug projects listen'} on a public address; bind them to 127.0.0.1 or a private node address unless that is intended`,
          }
        : { ok: true, stdout: 'no Tug project container listens on a public address' };
    },
  },
];
