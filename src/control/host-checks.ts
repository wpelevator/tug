import { collectResources, ownContainer } from '../host-resources.ts';
import type { ControlDoctorCheck } from './doctor.ts';

/** `sqlite`: control can query its database. */
export const sqliteDoctorCheck: ControlDoctorCheck = {
  name: 'sqlite',
  run: async ({ db }) => ({
    ok: true,
    value: db.get<{ count: number }>('SELECT COUNT(*) AS count FROM projects')!.count,
  }),
};

/** `docker`: control reaches the Docker daemon on its host. */
export const dockerDoctorCheck: ControlDoctorCheck = {
  name: 'docker',
  run: async ({ docker }) => ({ ok: true, output: (await docker.version()).Version }),
};

/** `resources`: control's load, memory, data disk and container usage. It reports values and never fails. */
export const resourcesDoctorCheck: ControlDoctorCheck = {
  name: 'resources',
  run: async ({ docker, dataDir }) => {
    const self = await ownContainer(docker, 'tug-control-control-1');
    return {
      ok: true,
      resources: await collectResources(docker, {
        diskPath: dataDir,
        containers: self ? [{ id: self, label: self }] : [],
      }),
    };
  },
};

/** `master_key`: whether control has the key that encrypts secrets at rest. */
export const masterKeyDoctorCheck: ControlDoctorCheck = {
  name: 'master_key',
  run: async (ctx) => ({ ok: true, configured: ctx.masterKeyConfigured }),
};
