import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { saveImageArchive } from '../../images/artifacts.ts';
import { assertImagePublished } from '../../images/image.ts';
import { AGENT_VOLUME } from '../migrate.ts';
import {
  controlPortCheck,
  ingressPortCheck,
  localImageBuildArgs,
  shellQuote as sh,
} from '../install.ts';
import { LIST_ADDRESSES_COMMAND, parseAddressCandidates, sortCandidates } from '../onboarding.ts';
import type { AddressCandidate } from '../onboarding.ts';
import type { ControlBinding } from '../upgrade.ts';
import { hostProbeScript, parseHostProbe, urlHost } from '../control-bind.ts';
import type { HostProbe } from '../control-bind.ts';
import { runStep, sshHostKeyHint, STAGE_MARKER } from '../process.ts';
import type { StepProgress } from '../process.ts';
import { runCapture, templatesDir } from './context.ts';
import type { CliRuntime } from '../runtime.ts';

export async function preflightRemote(
  rt: CliRuntime,
  target: string,
  {
    controlUrl,
    controlBindings = [],
    ingressPorts = [],
    minDiskMb = 1024,
    progress,
  }: {
    controlUrl?: string;
    /** Where control will publish its mTLS port: free on that address, or held by the control container. */
    controlBindings?: ControlBinding[];
    /** Ports an ingress node's Caddy binds (80 and 443): free, or held by tug's own Caddy or control. */
    ingressPorts?: number[];
    minDiskMb?: number;
    progress?: StepProgress;
  } = {},
): Promise<void> {
  const checks: [string, string, string][] = [
    [
      'docker.version',
      'docker version >/dev/null',
      'Install Docker Engine and ensure the SSH user can access it.',
    ],
    [
      'disk.space',
      `[ "$(df -Pm "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib)" | tail -1 | awk '{print $4}')" -ge ${Number(minDiskMb)} ]`,
      `Free at least ${minDiskMb}MB on the filesystem backing Docker's data root (usually /var/lib/docker), where the agent and control keep their state.`,
    ],
  ];
  for (const { port, hostIp } of controlBindings) {
    const where = hostIp ? `${hostIp}:${port}` : String(port);
    checks.push([
      `port.${where}.free`,
      controlPortCheck(port, hostIp),
      `Port ${where} is already in use on the target host by something other than the Tug control container; stop the conflicting service or choose another port.`,
    ]);
  }
  for (const port of ingressPorts) {
    checks.push([
      `ingress.port.${port}.free`,
      ingressPortCheck(port),
      `Port ${port} is already in use on the target host by something other than tug's Caddy or control, and an ingress node needs ports 80 and 443. Stop the web server holding it (see \`ss -ltnp\`), or add the node without --ingress.`,
    ]);
  }
  if (controlUrl)
    checks.push([
      'control.reachable',
      // TCP reachability only: no credential is copied to the host, and real TLS authorization happens when the agent connects.
      `timeout 5 bash -c ${sh(`exec 3<>/dev/tcp/${new URL(controlUrl).hostname.replace(/^\[|\]$/g, '')}/${new URL(controlUrl).port || 443}`)}`,
      'Verify DNS and the firewall from the node to the control port (control speaks mTLS only, so only TCP reachability is checked here).',
    ]);
  const script = `set -e
${checks.map(([name, cmd, fix]) => `echo "preflight: ${name}"; (${cmd}) || { echo "FAILED ${name}: ${fix}" >&2; exit 20; }`).join('\n')}
`;
  await runStep(rt, 'ssh', ['--', target, script], { progress });
}

/**
 * The tag a locally built image runs under on the host: the requested tag plus the image ID, so rebuilding `tug:local`
 * never leaves a running container pointing at a tag that now names another image (Docker would show its ID).
 */
export function immutableLocalTag(imageTag: string, imageId: string): string {
  return `${imageTag}-${imageId.replace(/^sha256:/, '').slice(0, 12)}`;
}

/** Builds the runtime image from the checkout, copies it to the host and returns the immutable tag to run. */
export async function transferTugImage(
  rt: CliRuntime,
  target: string,
  imageTag: string,
  progressOrStage: StepProgress | ((label: string) => void),
): Promise<string> {
  const progress =
    typeof progressOrStage === 'function' ? { stage: progressOrStage } : progressOrStage;
  const { stage } = progress;
  stage(`Checking architecture on ${target}`);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-runtime-'));
  const archive = path.join(directory, 'image.tar.gz');
  const remote = `/tmp/${path.basename(directory)}.tar.gz`;
  try {
    const uname = await runCapture(rt, 'ssh', ['--', target, 'uname -m']);
    stage(`Building Tug image ${imageTag}`);
    await runStep(rt, 'docker', localImageBuildArgs(imageTag, uname), { progress });
    const runTag = immutableLocalTag(
      imageTag,
      (
        await runCapture(rt, 'docker', ['image', 'inspect', '--format', '{{.Id}}', imageTag])
      ).trim(),
    );
    stage(`Exporting Tug image ${imageTag}`);
    await saveImageArchive(imageTag, archive, rt.env);
    stage(`Transferring Tug image to ${target}`);
    await runStep(rt, 'scp', ['-q', '--', archive, `${target}:${remote}`], { progress });
    stage(`Loading Tug image on ${target}`);
    await runStep(
      rt,
      'ssh',
      [
        '--',
        target,
        `set -eu\ntrap ${sh(`rm -f ${sh(remote)}`)} EXIT\ndocker load --input ${sh(remote)}\ndocker tag ${sh(imageTag)} ${sh(runTag)}`,
      ],
      { progress },
    );
    return runTag;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export async function dockerBootstrap(): Promise<string> {
  return fs.readFile(path.join(templatesDir, 'install-docker.sh'), 'utf8');
}

/** The remote command that runs the Docker bootstrap; `TUG_MARKER` lets the script name its stage in the progress line. */
export function bootstrapCommand(script: string): string {
  return `TUG_MARKER=${sh(STAGE_MARKER)} sh -eu -c ${sh(script)}`;
}

/** Installs Docker Engine over SSH. */
export async function bootstrapDocker(
  rt: CliRuntime,
  target: string,
  progress?: StepProgress,
): Promise<void> {
  await runStep(rt, 'ssh', ['--', target, bootstrapCommand(await dockerBootstrap())], {
    progress,
  });
}

/** A probe that cannot get past ssh's host key check says so at once, instead of reading as "no Docker" or "no answer". */
function probe(rt: CliRuntime, target: string, command: string) {
  const args = ['--', target, command];
  const result = spawnSync('ssh', args, {
    encoding: 'utf8',
    env: rt.env,
    cwd: rt.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hint = sshHostKeyHint('ssh', args, String(result.stderr ?? ''));
  if (hint) throw new Error(hint);
  return result;
}

/**
 * Fails before any host is touched when the published image does not exist yet; see `assertImagePublished`. The
 * manifest is looked up with this run's environment, so a Docker on its PATH is the one that answers.
 */
export function assertPublished(rt: CliRuntime, image: string): void {
  assertImagePublished(
    image,
    rt.inspectImage ??
      ((ref) => {
        const result = spawnSync('docker', ['manifest', 'inspect', ref], {
          encoding: 'utf8',
          timeout: 20_000,
          env: rt.env,
          cwd: rt.cwd,
        });
        return { status: result.status, stderr: String(result.stderr ?? '') };
      }),
  );
}

/** Whether the host already has a working Docker Engine. */
export function hostHasDocker(rt: CliRuntime, target: string): boolean {
  return probe(rt, target, 'docker version >/dev/null 2>&1').status === 0;
}

/** The host's short hostname, or undefined when it cannot be read. */
export function remoteHostname(rt: CliRuntime, target: string): string | undefined {
  const result = probe(rt, target, 'hostname -s');
  return result.status === 0 ? String(result.stdout).trim() || undefined : undefined;
}

/** The host's global IPv4 addresses, private ones first; empty when the host cannot say. */
export function discoverAddresses(rt: CliRuntime, target: string): AddressCandidate[] {
  const result = probe(rt, target, LIST_ADDRESSES_COMMAND);
  return result.status === 0 ? sortCandidates(parseAddressCandidates(String(result.stdout))) : [];
}

/**
 * The script that retires a node host: stops the agent and ingress, removes the project containers, networks and
 * agent state (the `tug-agent` volume holds the node key, so it always goes). Project volumes (your data) and the
 * ingress certificates go only with `deleteData`. A host that runs
 * the control plane is refused, because removing it would destroy the master key and the private CA.
 */
export function teardownScript(deleteData: boolean): string {
  return [
    'set -eu',
    "if docker ps -a --format '{{.Names}}' | grep -q '^tug-control'; then echo 'this host runs the control plane; retire it by hand (see docs/migration.md)' >&2; exit 3; fi",
    'docker rm -f tug-agent tug-caddy >/dev/null 2>&1 || true',
    'ids=$(docker ps -aq --filter label=tug.project --filter label=tug.job; docker ps -aq --filter label=tug.project)',
    '[ -z "$ids" ] || docker rm -fv $ids >/dev/null',
    "docker network ls -q --filter 'name=^tug_' | xargs -r docker network rm >/dev/null 2>&1 || true",
    // The volume holds the node key, so a volume that cannot be removed fails the teardown instead of being ignored.
    `if docker volume inspect ${AGENT_VOLUME} >/dev/null 2>&1; then docker volume rm ${AGENT_VOLUME} >/dev/null || { echo 'could not remove the ${AGENT_VOLUME} volume, which holds the node key; remove it by hand' >&2; exit 4; }; fi`,
    // Hosts installed before the state moved into the volume still have these directories.
    'rm -rf /etc/tug /var/lib/tug',
    ...(deleteData
      ? [
          'docker volume ls -q --filter label=tug.project | xargs -r docker volume rm >/dev/null',
          'docker volume rm tug-caddy-data tug-caddy-config tug-caddy-etc tug_restic_cache >/dev/null 2>&1 || true',
        ]
      : []),
    'echo "node host cleaned"',
  ].join('\n');
}

/** The control host's addresses and what the control URL's host resolves to there; empty lists when it cannot say. */
export function probeControlHost(rt: CliRuntime, target: string, controlUrl: string): HostProbe {
  const result = probe(rt, target, hostProbeScript(urlHost(controlUrl)));
  return result.status === 0
    ? parseHostProbe(String(result.stdout))
    : { addresses: [], resolved: [] };
}
