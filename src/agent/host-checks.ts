import { MIN_ENGINE_API, supportsEngineApi } from '../docker-api.ts';
import { collectResources, ownContainer } from '../host-resources.ts';
import { CADDY_CONTAINER, isIngressNode } from '../ingress.ts';
import { CHECK_OUTPUT_LIMIT } from './doctor.ts';
import type { NodeDoctorCheck } from './doctor.ts';

/** `docker.info`: the agent reaches the Docker daemon. */
export const dockerInfoDoctorCheck: NodeDoctorCheck = {
  name: 'docker.info',
  run: async ({ docker }) => ({
    ok: true,
    stdout: JSON.stringify(await docker.info(), null, 2).slice(-CHECK_OUTPUT_LIMIT),
    stderr: '',
  }),
};

/** `docker.version`: the daemon's Engine API is one the agent can use. */
export const dockerVersionDoctorCheck: NodeDoctorCheck = {
  name: 'docker.version',
  run: async ({ docker }) => {
    const version = await docker.version();
    if (!supportsEngineApi(version.ApiVersion))
      throw new Error(
        `Docker Engine API ${version.ApiVersion} is older than the ${MIN_ENGINE_API} the agent needs (Docker 20.10+)`,
      );
    return {
      ok: true,
      stdout: JSON.stringify(version, null, 2).slice(-CHECK_OUTPUT_LIMIT),
      stderr: '',
    };
  },
};

/** `ingress.caddy`: on an ingress node, the state of the Caddy container. */
export const caddyDoctorCheck: NodeDoctorCheck = {
  name: 'ingress.caddy',
  applies: ({ stateDir }) => isIngressNode(stateDir),
  run: async ({ docker }) => ({
    ok: true,
    stdout: String((await docker.inspectContainer(CADDY_CONTAINER)).State?.Status).slice(
      -CHECK_OUTPUT_LIMIT,
    ),
    stderr: '',
  }),
};

/** `host.resources`: the node's load, memory, state disk and the agent's and Caddy's usage. It never fails. */
export const resourcesDoctorCheck: NodeDoctorCheck = {
  name: 'host.resources',
  run: async ({ docker, stateDir }) => {
    const containers: { id: string; label: string }[] = [];
    const self = await ownContainer(docker, 'tug-agent');
    if (self) containers.push({ id: self, label: self });
    if (await isIngressNode(stateDir))
      containers.push({ id: CADDY_CONTAINER, label: CADDY_CONTAINER });
    return {
      ok: true,
      resources: await collectResources(docker, { diskPath: stateDir, containers }),
    };
  },
};
