import type { LocalDoctorCheck } from './doctor.ts';

/** `node`: the version of `node` on PATH, which can differ from the runtime running tug. */
export const nodeDoctorCheck: LocalDoctorCheck = {
  name: 'node',
  run: async ({ capture }) => ({
    ok: true,
    output: (await capture('node', ['--version'])).trim(),
  }),
};

/** Why `tug doctor` does not fail on a machine with no Docker daemon. */
export const LOCAL_DOCKER_SKIP = 'needed only for --build-local';

/** `docker`: the local Docker daemon that `deploy --build-local` builds with; its absence is not a problem. */
export const dockerDoctorCheck: LocalDoctorCheck = {
  name: 'docker',
  run: async ({ capture }) => {
    try {
      return {
        ok: true,
        output: (await capture('docker', ['version', '--format', '{{.Server.Version}}'])).trim(),
      };
    } catch {
      return { ok: true, skipped: LOCAL_DOCKER_SKIP };
    }
  },
};
