import fsp from 'node:fs/promises';
import { withProgress } from '../progress.ts';
import { formatBytes } from './backup.ts';
import { runProcess, runStep, SshHostKeyError, sshHostKeyHint, STAGE_MARKER } from '../process.ts';
import type { Command } from 'commander';
import { canPrompt, confirm } from '../prompt.ts';
import { CONTROL_CONTAINER, defaultControlUrl, shellQuote as sh } from '../install.ts';
import type { StepProgress } from '../process.ts';
import {
  ROLLBACK_TAG,
  alreadyRunning,
  controlPortMapping,
  imageIdScript,
  inspectControlScript,
  parseControlInspect,
  parseImageId,
  readControlCaScript,
  rollbackImageScript,
  rollbackTagNeeded,
  restartControlScript,
  rollbackTagScript,
  stopControlScript,
} from '../upgrade.ts';
import type { ControlBinding, ControlInstall } from '../upgrade.ts';
import {
  ALL_INTERFACES_LABEL,
  candidateLabel,
  chooseControlBindings,
  describeBindings,
  isPublicBinding,
  noBindingMessage,
  urlHost,
} from '../control-bind.ts';
import type { BindingInput } from '../control-bind.ts';
import { terminalPicker } from '../pick.ts';
import { isPort } from '../../node-address.ts';
import { defaultImage, resolveImage } from '../../images/image.ts';
import { decodeCredential, fingerprintPem, writeFileDurable } from '../../pki.ts';
import { loadTemplate } from '../load-template.ts';
import { errMessage } from '../../errors.ts';
import { CONTROL_BACKUP_WAIT_MS } from '../../protocol.ts';
import {
  collectList,
  download,
  loadCfg,
  print,
  readEnvValues,
  readStdin,
  request,
  runCapture,
  templatesDir,
  upload,
} from './context.ts';
import type { InstallOpts } from './context.ts';
import {
  assertPublished,
  bootstrapDocker,
  hostHasDocker,
  preflightRemote,
  probeControlHost,
  transferTugImage,
} from './host.ts';
import { importCredential } from './init.ts';
import {
  CONTROL_LEFTOVERS,
  CONTROL_VOLUME,
  LEGACY_CONTROL_DIR,
  controlGuardScript,
  controlMigrateScript,
} from '../migrate.ts';
import { out, err, resolvePath } from '../runtime.ts';
import type { CliRuntime } from '../runtime.ts';

const PREVIEW_NOTE =
  'This only checked the backup and changed nothing; add --confirm to restore it.';
/** Where `control restore --from-destination` reads the control password: this variable, else the stdin line after the credential values. */
const CONTROL_PASSWORD_VARIABLE = 'TUG_CONTROL_BACKUP_PASSWORD';

interface ControlBackupListing {
  destinationConfigured: boolean;
  repository: string | null;
  local: {
    id: string;
    createdAt: string;
    path: string | null;
    onDisk: boolean;
    sizeBytes: number | null;
    images: boolean | null;
  }[];
  remote: {
    state: 'ok' | 'missing' | 'error';
    snapshots: { shortId: string; time: string; tags: string[]; sizeBytes?: number }[];
    error?: string;
  } | null;
}

interface SetupOpts extends InstallOpts {
  extraSan: string[];
  port: string;
  bind: string[];
  credentialOut?: string;
  import: boolean;
  recoverRoot?: boolean;
  yes?: boolean;
}

/** Replaces the control container with one running `image` on the same volume; the data is never touched. */
async function installControlContainer(
  rt: CliRuntime,
  sshTarget: string,
  plan: Omit<ControlInstall, 'imageId'>,
  progress: StepProgress,
): Promise<void> {
  const remote = await loadTemplate(templatesDir, 'control-install.sh', {
    IMAGE_SH: sh(plan.image),
    CONTROL_URL_SH: sh(new URL(plan.controlUrl).origin),
    EXTRA_SANS_SH: sh(plan.extraSans.join(',')),
    PORT_FLAGS: plan.bindings
      .map(
        (binding) =>
          `-p ${binding.hostIp ? sh(controlPortMapping(binding)) : controlPortMapping(binding)}`,
      )
      .join(' '),
    MARKER: STAGE_MARKER,
    CONTAINER_SH: sh(CONTROL_CONTAINER),
  });
  await runStep(rt, 'ssh', ['--', sshTarget, remote], { progress });
}

/** The control `control setup` would replace, or undefined when there is none it created. */
async function readExistingControl(
  rt: CliRuntime,
  sshTarget: string,
): Promise<ControlInstall | undefined> {
  try {
    return parseControlInspect(
      await runCapture(rt, 'ssh', ['--', sshTarget, inspectControlScript]),
    );
  } catch (e) {
    if (e instanceof SshHostKeyError) throw e;
    return undefined;
  }
}

/**
 * Where control publishes its port: `--bind` or `controlBind`, the binding of the control already there, or the
 * control URL's address on the host. When none applies a terminal chooses from the host's addresses (never defaulting
 * to every interface); without one, setup stops before changing anything.
 */
async function resolveControlBindings(
  rt: CliRuntime,
  sshTarget: string,
  input: Omit<BindingInput, 'probe'> & { explicitSource: string },
  interactive: boolean,
): Promise<{ bindings: ControlBinding[]; source: string; public: boolean }> {
  const probe = probeControlHost(rt, sshTarget, input.controlUrl);
  const choice = chooseControlBindings({ ...input, probe });
  if (choice.kind === 'chosen')
    return {
      bindings: choice.bindings,
      public: choice.public,
      source: {
        bind: input.explicitSource,
        kept: 'kept from the running control',
        url: `the control URL's address on ${sshTarget}`,
      }[choice.source],
    };
  if (!interactive) throw new Error(noBindingMessage(input.controlUrl, choice.candidates));
  const labels = [...choice.candidates.map(candidateLabel), ALL_INTERFACES_LABEL];
  const index = await terminalPicker(rt).one(
    `${urlHost(input.controlUrl)} is not an address of ${sshTarget}. Where should control listen? Clients and agents must reach the address you pick (behind NAT, pick the address the public IP forwards to)`,
    labels,
    0,
  );
  const hostIp = index < choice.candidates.length ? choice.candidates[index].address : '0.0.0.0';
  const bindings = [{ port: input.port, hostIp }];
  return { bindings, public: bindings.some(isPublicBinding), source: 'chosen in the terminal' };
}

/** Running `control setup` over an existing control rebuilds it from this run's flags alone; say what that changes. */
function warnWhenSetupChangesInstall(
  rt: CliRuntime,
  sshTarget: string,
  existing: ControlInstall | undefined,
  plan: { controlUrl: string; bindings: ControlBinding[]; extraSans: string[] },
): void {
  if (!existing) return; // nothing installed yet (or not by setup): there is nothing to compare
  const oldBindings = existing.bindings.map(controlPortMapping).join(', ');
  const newBinding = plan.bindings.map(controlPortMapping).join(', ');
  const changes = [
    ...(oldBindings !== newBinding ? [`bindings ${oldBindings} -> ${newBinding}`] : []),
    ...(new URL(existing.controlUrl).origin !== new URL(plan.controlUrl).origin
      ? [`control URL ${existing.controlUrl} -> ${new URL(plan.controlUrl).origin}`]
      : []),
    ...(existing.extraSans.slice().sort().join(',') !== plan.extraSans.slice().sort().join(',')
      ? [`extra names [${existing.extraSans.join(', ')}] -> [${plan.extraSans.join(', ')}]`]
      : []),
  ];
  if (changes.length)
    err(
      rt,
      `note: control is already installed on ${sshTarget} and this run changes its settings (${changes.join('; ')}); to move to a new release and keep them, use \`tug control upgrade\``,
    );
}

interface UpgradeOpts {
  to?: string;
  image?: string;
  buildLocalImage?: boolean;
  force?: boolean;
  rollback?: boolean;
  yes?: boolean;
}

/** The control's own version, retried while the container finishes starting; undefined without a credential or an answer. */
async function waitForControlVersion(rt: CliRuntime): Promise<string | undefined> {
  if (!loadCfg(rt).credential) return undefined;
  for (let i = 0; i < 15; i++) {
    try {
      return (await request<{ v: string }>(rt, 'GET', '/api/v1/version')).v;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return undefined;
}

/**
 * `control upgrade`: replaces the control container on the host with one running another image, keeping the port,
 * the advertised URL and the extra names it was installed with (read from the running container, so nothing has to be
 * passed again). The previous image is tagged `tug:rollback` first; the data volume and the CA are never touched, and
 * the CA is compared before and after.
 */
export async function runControlUpgrade(
  rt: CliRuntime,
  sshTargetArg: string | undefined,
  o: UpgradeOpts,
): Promise<boolean> {
  const cfg = loadCfg(rt);
  const sshTarget = sshTargetArg ?? cfg.controlSsh;
  if (!sshTarget)
    throw new Error(
      `control upgrade needs the control host: pass <ssh-target> or set controlSsh in ${cfg.file}`,
    );
  if (o.rollback && (o.to || o.image || o.buildLocalImage))
    throw new Error('--rollback cannot be combined with --to, --image or --build-local-image');
  if (o.to && (o.image || o.buildLocalImage))
    throw new Error(
      '--to names a published version; it cannot be combined with --image or --build-local-image',
    );
  const image = o.rollback
    ? ROLLBACK_TAG
    : resolveImage(
        o.image ?? (o.to ? defaultImage(o.to) : undefined),
        o.buildLocalImage,
        rt.version,
      );
  if (!o.rollback) assertPublished(rt, image);
  return withProgress(rt, `Upgrading control on ${sshTarget}`, async (progress) => {
    progress.stage(`Reading the control installation on ${sshTarget}`);
    const inspection = await runCapture(rt, 'ssh', ['--', sshTarget, inspectControlScript]).catch(
      (e: unknown) => {
        if (e instanceof SshHostKeyError) throw e;
        throw new Error(
          `no control installation to upgrade on ${sshTarget} (${errMessage(e)}); \`tug control setup <ssh-target>\` installs one`,
          { cause: e },
        );
      },
    );
    const current = parseControlInspect(inspection);
    if (o.rollback) await runCapture(rt, 'ssh', ['--', sshTarget, rollbackImageScript]);
    const targetId = parseImageId(
      await runCapture(rt, 'ssh', ['--', sshTarget, imageIdScript(image)]),
    );
    if (alreadyRunning(current.imageId, targetId, o.force) && !o.buildLocalImage) {
      err(
        rt,
        `control on ${sshTarget} already runs ${image}; nothing to do (--force recreates it)`,
      );
      print(rt, { ok: true, sshTarget, image, upgraded: false });
      return true;
    }
    err(
      rt,
      [
        o.rollback ? 'Control rollback plan' : 'Control upgrade plan',
        `  host:        ${sshTarget}`,
        `  image:       ${current.image} -> ${image}`,
        `  mTLS ports:  ${current.bindings.map(controlPortMapping).join(', ')} (kept)`,
        ...(current.bindings.some((b) => !b.hostIp)
          ? [
              '  note:        control is published on every interface; `tug control setup --bind <address>` limits it to one',
            ]
          : []),
        `  control URL: ${current.controlUrl} (kept)`,
        ...(current.extraSans.length
          ? [`  extra names: ${current.extraSans.join(', ')} (kept)`]
          : []),
        ...(o.rollback
          ? [
              '  note:        a newer control may already have migrated the database; one that cannot read it',
              '               restarts in a loop until you restore the tug.db.pre-v<N>.bak copy or a control backup',
            ]
          : []),
      ].join('\n'),
    );
    if (
      canPrompt(rt) &&
      !o.yes &&
      !(await confirm(rt, `${o.rollback ? 'Roll back' : 'Upgrade'} control?`))
    )
      throw new Error('cancelled; nothing was changed');
    progress.stage(`Checking control host ${sshTarget}`);
    await preflightRemote(rt, sshTarget, {
      controlBindings: current.bindings,
      minDiskMb: 2048,
      progress,
    });
    const runImage = o.buildLocalImage
      ? await transferTugImage(rt, sshTarget, image, progress)
      : image;
    progress.stage(`Checking control data on ${sshTarget}`);
    // The guard runs first: on a legacy host it refuses with the migrate hint before anything creates the volume.
    await runStep(rt, 'ssh', ['--', sshTarget, controlGuardScript(runImage)], { progress });
    // Read by image ID: the running container's tag may since name another image, and the ID is always on the host.
    const before = fingerprintPem(
      await runCapture(rt, 'ssh', ['--', sshTarget, readControlCaScript(current.imageId)]),
    );
    const runImageId = parseImageId(
      await runCapture(rt, 'ssh', ['--', sshTarget, imageIdScript(runImage)]),
    );
    if (!o.rollback && rollbackTagNeeded(current.imageId, runImageId)) {
      progress.stage(`Keeping ${current.image} as ${ROLLBACK_TAG}`);
      await runStep(rt, 'ssh', ['--', sshTarget, rollbackTagScript(current.imageId)], { progress });
    }
    progress.stage(`Replacing control on ${sshTarget}`);
    await installControlContainer(rt, sshTarget, { ...current, image: runImage }, progress);
    const after = fingerprintPem(
      await runCapture(rt, 'ssh', ['--', sshTarget, readControlCaScript(runImage)]),
    );
    if (after !== before)
      throw new Error(
        `control's CA changed from ${before} to ${after} during the upgrade; inspect /data/pki on ${sshTarget} before using it`,
      );
    progress.stage('Waiting for control to answer');
    const version = await waitForControlVersion(rt);
    if (!version)
      err(
        rt,
        `control restarted but did not answer yet (or no credential is configured); check \`tug doctor\` and \`docker logs ${CONTROL_CONTAINER}\` on ${sshTarget}`,
      );
    err(
      rt,
      `control now runs ${runImage}${version ? ` (version ${version})` : ''}; match the agents next with \`tug node upgrade --all\``,
    );
    print(rt, {
      ok: true,
      sshTarget,
      image: runImage,
      upgraded: true,
      ...(version ? { version } : {}),
    });
    return true;
  });
}

/** `control setup`, also registered as the top-level shortcut `setup`. */
function addSetup(rt: CliRuntime, parent: Command, description: string): void {
  parent
    .command('setup <sshTarget>')
    .description(description)
    .option(
      '--extra-san <name>',
      'additional DNS name or IP for the server certificate (repeat or comma-separate for several)',
      collectList,
      [],
    )
    .option(
      '--image <tag>',
      "Tug image to run (default: ghcr.io/wpelevator/tug:<this CLI's version>)",
    )
    .option(
      '--install-docker',
      'install missing Docker Engine (and Buildx) on supported Debian, Ubuntu, Fedora and RHEL-compatible hosts (root required); in a terminal you are asked when they are missing',
    )
    .option(
      '--build-local-image',
      'build the image from the current checkout and copy it to the host over SSH (tags it tug:local unless --image is set); for development',
    )
    .option('--port <port>', 'published mTLS port', '8443')
    .option(
      '--bind <address>',
      "address of the control host to publish the mTLS port on (repeat or comma-separate for several; 0.0.0.0 publishes on every interface). Default: the existing control's binding, else the control URL's address when the host has it",
      collectList,
      [],
    )
    .option(
      '--credential-out <file>',
      'also write the root credential to this 0600 file (for example to hand it to CI)',
    )
    .option(
      '--no-import',
      'do not import the root credential into the local config (requires --credential-out)',
    )
    .option(
      '--recover-root',
      "replace root's key from the control host without the API (lost credential); other admins are unaffected",
    )
    .option('-y, --yes', 'do not ask for confirmation in a terminal')
    .action(async (sshTarget: string, o: SetupOpts, command: Command) => {
      const cfg = loadCfg(rt);
      if (!o.import && !o.credentialOut)
        throw new Error('--no-import needs --credential-out, or the root credential would be lost');
      if (!isPort(Number(o.port)) || !/^\d+$/.test(o.port))
        throw new Error('--port must be an integer from 1 to 65535');
      // The control URL clients use: --control-url, TUG_CONTROL_URL or the config's controlUrl, else the SSH target's host
      // and the published port. Clients verify a name generated from the CA, so this is only an address.
      const controlUrl = cfg.requestedControlUrl ?? defaultControlUrl(sshTarget, o.port);
      err(
        rt,
        `control URL: ${controlUrl} (${cfg.requestedControlUrl ? 'from --control-url, TUG_CONTROL_URL or the config file' : 'from the SSH target and --port'}); clients connect there by default`,
      );
      const interactive = canPrompt(rt);
      let missingDocker = false;
      if (!o.installDocker && interactive && !hostHasDocker(rt, sshTarget)) {
        missingDocker = true;
        o.installDocker = await confirm(
          rt,
          `Docker is not installed on ${sshTarget}. Install it now (needs root)?`,
        );
      }
      const image = resolveImage(o.image, o.buildLocalImage, rt.version);
      assertPublished(rt, image);
      const port = Number(o.port);
      const existing = await readExistingControl(rt, sshTarget);
      const bind = await resolveControlBindings(
        rt,
        sshTarget,
        {
          controlUrl,
          port,
          explicit: o.bind.length ? o.bind : (cfg.controlBind ?? []),
          explicitSource: o.bind.length ? '--bind' : 'controlBind in the config file',
          existing,
        },
        interactive,
      );
      if (bind.public)
        err(
          rt,
          `note: control will be reachable on ${bind.bindings.map(controlPortMapping).join(', ')} from anywhere that can reach this address, including the internet unless a firewall blocks it; mutual TLS still refuses anyone without a credential. To keep it private, advertise a private address with --control-url, or pass --bind <private address>`,
        );
      err(
        rt,
        [
          'Control plan',
          `  host:        ${sshTarget}`,
          `  control URL: ${controlUrl}`,
          `  mTLS port:   ${describeBindings(bind.bindings, controlPortMapping)}, ${bind.source}`,
          `  image:       ${image}`,
          `  docker:      ${o.installDocker ? 'install Engine' : missingDocker ? 'not installed (the preflight will fail)' : 'must already be installed'}`,
          `  credential:  ${[o.import ? 'imported into the local config' : '', o.credentialOut ? `written to ${o.credentialOut}` : ''].filter(Boolean).join(' and ')}`,
        ].join('\n'),
      );
      if (interactive && !o.yes && !(await confirm(rt, 'Install the control plane?')))
        throw new Error('cancelled; nothing was changed');
      return withProgress(rt, `Preparing control on ${sshTarget}`, async (progress) => {
        if (o.installDocker) {
          progress.stage(`Installing Docker on ${sshTarget}`);
          await bootstrapDocker(rt, sshTarget, progress);
        }
        progress.stage(`Checking control host ${sshTarget}`);
        await preflightRemote(rt, sshTarget, {
          controlBindings: bind.bindings,
          minDiskMb: 2048,
          progress,
        });
        warnWhenSetupChangesInstall(rt, sshTarget, existing, {
          controlUrl,
          bindings: bind.bindings,
          extraSans: o.extraSan,
        });
        const runImage = o.buildLocalImage
          ? await transferTugImage(rt, sshTarget, image, progress)
          : image;
        // Before anything is written: a control host that still keeps its data in the old directory must migrate first,
        // or a fresh control would create a second CA on an empty volume (--recover-root included).
        progress.stage(`Checking control data on ${sshTarget}`);
        await runStep(rt, 'ssh', ['--', sshTarget, controlGuardScript(runImage)], { progress });
        progress.stage(`Installing control on ${sshTarget}`);
        await installControlContainer(
          rt,
          sshTarget,
          {
            image: runImage,
            controlUrl,
            bindings: bind.bindings,
            extraSans: o.extraSan,
          },
          progress,
        );
        // Upgrades never reissue root: fresh installs create it, `--recover-root` replaces its key. Output goes straight to files.
        const issue = `docker exec ${sh(CONTROL_CONTAINER)} node dist/main.js control issue-credential --name root --role admin${o.recoverRoot ? ' --replace' : ''}`;
        progress.stage(`Issuing root credential on ${sshTarget}`);
        const out = await runProcess(rt, 'ssh', ['--', sshTarget, issue], { capture: true });
        if (out.status !== 0) {
          if (!o.recoverRoot && /already used/.test(String(out.stderr)))
            err(
              rt,
              'control already has a root credential; upgrade complete (pass --recover-root to replace it)',
            );
          else
            throw new Error(
              [
                `issuing the root credential failed: ${String(out.stderr).trim()}`,
                sshHostKeyHint('ssh', ['--', sshTarget, issue], String(out.stderr)),
              ]
                .filter(Boolean)
                .join('\n'),
            );
        } else {
          const text = `${String(out.stdout).trim()}\n`;
          decodeCredential(text);
          // Fail closed before any local write: a credential for a CA the control did not persist is the
          // control-rewrote-credentials incident exactly, and importing it silently breaks every later CLI call.
          const persisted = await runProcess(
            rt,
            'ssh',
            ['--', sshTarget, `docker exec ${sh(CONTROL_CONTAINER)} cat /data/pki/ca.crt`],
            { capture: true },
          );
          const issuedFp = (() => {
            try {
              return fingerprintPem(decodeCredential(text).ca);
            } catch (e: unknown) {
              throw new Error(
                `the issued root credential holds no PEM CA (${errMessage(e)}); refusing to write local state`,
                { cause: e },
              );
            }
          })();
          // An unreadable persisted CA (an older image, a failed cat) degrades to a warning: nothing to compare.
          // A readable-but-different CA must refuse the write outside any parse guard, so it stays fail-closed.
          let onDiskFp: string | undefined;
          let onDiskError = '';
          try {
            onDiskFp = fingerprintPem(String(persisted.stdout));
          } catch (e: unknown) {
            onDiskError = errMessage(e);
          }
          if (!onDiskFp)
            err(
              rt,
              `note: skipped the CA-consistency check — could not read the control's persisted CA (${onDiskError})`,
            );
          else if (issuedFp !== onDiskFp)
            throw new Error(
              `the issued root credential is signed by CA ${issuedFp}, but the control persisted CA ${onDiskFp}; refusing to write local state — inspect /data/pki on ${sshTarget}`,
            );
          if (o.credentialOut) {
            await writeFileDurable(resolvePath(rt, o.credentialOut), text, 0o600);
            err(rt, `root credential written to ${o.credentialOut}`);
          }
          if (o.import) {
            const { controlUrl: connectUrl, project } = command.optsWithGlobals<{
              controlUrl?: string;
              project?: string;
            }>();
            await importCredential(rt, cfg, text, { controlUrl: connectUrl, project });
          }
        }
        print(rt, { ok: true, sshTarget, url: controlUrl });
      });
    });
}

interface ContainerOpts {
  yes?: boolean;
}

/**
 * `control stop` and `control restart`: stop, or restart, the control container on the host over SSH. Only the
 * container changes: the `tug-control` volume, the image and the published ports stay as they are, so a restart brings
 * back the state on disk (after `control restore`, the restored one).
 */
export async function runControlContainer(
  rt: CliRuntime,
  action: 'stop' | 'restart',
  sshTargetArg: string | undefined,
  o: ContainerOpts,
): Promise<void> {
  const cfg = loadCfg(rt);
  const sshTarget = sshTargetArg ?? cfg.controlSsh;
  if (!sshTarget)
    throw new Error(
      `control ${action} needs the control host: pass <ssh-target> or set controlSsh in ${cfg.file}`,
    );
  err(
    rt,
    [
      action === 'stop' ? 'Control stop plan' : 'Control restart plan',
      `  host:      ${sshTarget}`,
      `  container: ${CONTROL_CONTAINER} (${action === 'stop' ? 'stopped' : 'restarted, or started when stopped'})`,
      `  kept:      the ${CONTROL_VOLUME} volume, the image and the published ports`,
      ...(action === 'stop'
        ? [
            '  note:      nodes keep serving their workloads, and cannot get new work or report until control runs; `tug control restart` starts it again',
          ]
        : []),
    ].join('\n'),
  );
  if (
    canPrompt(rt) &&
    !o.yes &&
    !(await confirm(rt, `${action === 'stop' ? 'Stop' : 'Restart'} control?`))
  )
    throw new Error('cancelled; nothing was changed');
  await withProgress(
    rt,
    `${action === 'stop' ? 'Stopping' : 'Restarting'} control on ${sshTarget}`,
    async (progress) => {
      await runStep(
        rt,
        'ssh',
        ['--', sshTarget, action === 'stop' ? stopControlScript : restartControlScript],
        { progress },
      );
      if (action === 'stop') {
        print(rt, { ok: true, sshTarget, container: CONTROL_CONTAINER, stopped: true });
        return;
      }
      progress.stage('Waiting for control to answer');
      const version = await waitForControlVersion(rt);
      if (!version)
        err(
          rt,
          `control restarted but did not answer yet (or no credential is configured); check \`tug doctor\` and \`docker logs ${CONTROL_CONTAINER}\` on ${sshTarget}`,
        );
      print(rt, {
        ok: true,
        sshTarget,
        container: CONTROL_CONTAINER,
        restarted: true,
        ...(version ? { version } : {}),
      });
    },
  );
}

const RESTART_NOTE =
  'control must restart to use the restored state: run `tug control restart [<ssh-target>]` (the SSH target defaults to controlSsh) with your original operator credential';

/** A restore that wants a restart names the command that does it. */
function noteRestart(rt: CliRuntime, result: unknown): void {
  if ((result as { restartRequired?: boolean } | null)?.restartRequired) err(rt, RESTART_NOTE);
}

export function registerControl(rt: CliRuntime, program: Command): void {
  const description =
    'install the control plane on a Docker-capable host over SSH and import the root credential into the local config; it listens for mTLS only, so front it with TCP passthrough rather than a terminating proxy';
  const control = program
    .command('control')
    .description('install, back up and restore the control plane');
  addSetup(rt, control, description);
  control
    .command('upgrade [sshTarget]')
    .description(
      "replace the control container with another Tug image (default: this CLI's version) over SSH, keeping the port, URL and extra names it runs with and the data volume; the previous image stays as tug:rollback. The SSH target defaults to controlSsh in the config file",
    )
    .option('--to <version>', "upgrade to this published version instead of the CLI's own")
    .option(
      '--image <tag>',
      "Tug image to run (default: ghcr.io/wpelevator/tug:<this CLI's version>)",
    )
    .option(
      '--build-local-image',
      'build the image from the current checkout and copy it to the host over SSH (tags it tug:local unless --image is set); for development',
    )
    .option('--rollback', 'go back to the image kept as tug:rollback by the last upgrade')
    .option('--force', 'recreate the container even when it already runs the target image')
    .option('-y, --yes', 'do not ask for confirmation in a terminal')
    .action(async (sshTarget: string | undefined, o: UpgradeOpts) => {
      if (!(await runControlUpgrade(rt, sshTarget, o))) rt.exitCode = 1;
    });
  control
    .command('stop [sshTarget]')
    .description(
      `stop the control container over SSH, for example to isolate an old control before a replacement takes over; it touches nothing else (the ${CONTROL_VOLUME} volume, the image and the published ports stay) and stays stopped, also after a reboot of the host, until \`tug control restart\`. The SSH target defaults to controlSsh in the config file`,
    )
    .option('-y, --yes', 'do not ask for confirmation in a terminal')
    .action(async (sshTarget: string | undefined, o: ContainerOpts) =>
      runControlContainer(rt, 'stop', sshTarget, o),
    );
  control
    .command('restart [sshTarget]')
    .description(
      `restart the control container over SSH (it starts it when it is stopped), as \`tug control restore\` asks; it keeps the ${CONTROL_VOLUME} volume, the image and the published ports, unlike \`control upgrade --force\`, which recreates the container. The SSH target defaults to controlSsh in the config file`,
    )
    .option('-y, --yes', 'do not ask for confirmation in a terminal')
    .action(async (sshTarget: string | undefined, o: ContainerOpts) =>
      runControlContainer(rt, 'restart', sshTarget, o),
    );
  control
    .command('migrate <sshTarget>')
    .description(
      `move the control data of a control plane installed before it lived in a Docker volume from ${LEGACY_CONTROL_DIR} into the ${CONTROL_VOLUME} volume and restart control on it, keeping its image, URL and port. Run it before the next control setup on such a host, which refuses until then`,
    )
    .action(async (sshTarget: string) =>
      withProgress(rt, `Migrating control data on ${sshTarget}`, async (progress) => {
        await runStep(rt, 'ssh', ['--', sshTarget, controlMigrateScript(STAGE_MARKER)], {
          progress,
        });
        err(
          rt,
          `${LEGACY_CONTROL_DIR} is no longer used; remove it on ${sshTarget} once control is confirmed healthy (it holds a copy of the master key and the CA)`,
        );
        print(rt, { ok: true, sshTarget, volume: CONTROL_VOLUME, leftover: CONTROL_LEFTOVERS });
      }),
    );
  addSetup(rt, program, 'shortcut for `tug control setup`');
  const backup = control
    .command('backup')
    .description(
      'back the control plane up into the backup destination (state, PKI and master key; never build images or workload volumes) and print the snapshot id. --local or -o make an archive instead. It is also the parent of `list`',
    )
    .option(
      '--local',
      'make an archive on the control host (in its backup directory) instead of storing a backup in the destination: state, PKI, master key and the retained build archives, which --no-images leaves out',
    )
    .option(
      '--no-images',
      'with --local or -o, leave the retained build archives out (deploy again to rebuild them); an error without them, because only an archive has build images',
    )
    .option(
      '--download',
      'also save the archive on this machine; implies --local. It holds the master key and the CA key, so store it encrypted. The copy on control stays in its backup directory',
    )
    .option(
      '-o, --output <file>',
      'save the archive on this machine as <file>; implies --local and --download. An existing file is never overwritten; without -o, --download uses ./tug-control-backup-<id>.tar.gz',
    )
    .action(
      async (o: { images: boolean; local?: boolean; download?: boolean; output?: string }) => {
        // The request answers when the backup is done, and a locked repository is waited on for ten minutes first.
        const wait = {
          waitMs: Number(rt.env.TUG_CONTROL_BACKUP_WAIT_MS) || CONTROL_BACKUP_WAIT_MS,
          stillRunning:
            'the backup may still be running, or waiting for the repository lock, on control. Its outcome is in `tug backup list` (the control line), or `tug events --project _control`',
        };
        const archive = Boolean(o.local || o.download || o.output);
        if (!archive) {
          // Only an archive has build images, so --no-images must not quietly turn this into one.
          if (!o.images) throw new Error('--no-images applies to an archive; add --local or -o');
          return withProgress(
            rt,
            'Storing control-plane backup in the backup destination',
            async () =>
              print(
                rt,
                await request(
                  rt,
                  'POST',
                  '/api/v1/control/backups/run',
                  { toDestination: true },
                  false,
                  wait,
                ),
              ),
          );
        }
        return withProgress(rt, 'Creating control-plane backup', async (progress) => {
          // Refuse before the backup exists on control when the chosen file is already there.
          if (o.output && (await fsp.stat(resolvePath(rt, o.output)).catch(() => null)))
            throw new Error(`${o.output} already exists; choose another file with -o`);
          const result = await request<{
            backupId: string;
            artifactRef: string;
            state: string;
            images: boolean;
          }>(rt, 'POST', '/api/v1/control/backups/run', { images: o.images }, false, wait);
          if (!o.download && !o.output) return print(rt, result);
          const file = resolvePath(rt, o.output ?? `tug-control-backup-${result.backupId}.tar.gz`);
          progress.stage(`Downloading the archive to ${file}`);
          await download(
            rt,
            `/api/v1/control/backups/${encodeURIComponent(result.backupId)}/download`,
            file,
          );
          err(
            rt,
            `Saved ${file}: ${result.images ? 'with' : 'without'} build images, no workload volumes. It contains the master key and the CA private key, so store it encrypted. A copy also stays on control at ${result.artifactRef}; delete it there when you no longer need it.`,
          );
          print(rt, { ...result, downloadedTo: file, serverCopy: result.artifactRef });
        });
      },
    );
  backup
    .command('list')
    .description(
      'show the control backups on the control host and the ones actually stored in the backup destination, with the snapshot ids that `control restore --snapshot` takes',
    )
    .option('--json', 'print the full result as JSON')
    .action(async (o: { json?: boolean }) => {
      const listing = await request<ControlBackupListing>(rt, 'GET', '/api/v1/control/backups');
      if (o.json) return print(rt, listing);
      out(rt, `repository: ${listing.repository ?? 'none (no backup destination is configured)'}`);
      out(rt, listing.local.length ? 'on the control host:' : 'on the control host: none');
      for (const copy of listing.local)
        out(
          rt,
          `  ${copy.id}\t${copy.createdAt}\t${copy.onDisk ? formatBytes(copy.sizeBytes) : 'gone from disk'}\t${copy.images === false ? 'no images' : copy.images ? 'with images' : '-'}\t${copy.path ?? '-'}`,
        );
      if (!listing.remote) return;
      if (listing.remote.state === 'error') {
        out(rt, `in the destination: unreadable: ${listing.remote.error}`);
        rt.exitCode = 1;
        return;
      }
      out(
        rt,
        listing.remote.snapshots.length
          ? 'in the destination (newest first; each holds the database, CA and master key, never workload volumes):'
          : 'in the destination: none yet',
      );
      for (const snapshot of listing.remote.snapshots)
        out(
          rt,
          `  ${snapshot.shortId}\t${snapshot.time}\t${formatBytes(snapshot.sizeBytes ?? null)}\t${snapshot.tags.includes('images:none') ? 'no images' : 'images not recorded'}\t${snapshot.tags.filter((tag) => tag !== 'control' && tag !== 'images:none').join(' ')}`,
        );
    });
  control
    .command('restore [artifactRef]')
    .description(
      'restore a control-plane backup, from an archive path on the control-plane host, an archive saved on this machine (--from-file) or the shared backup destination (--from-destination); requires a control restart. Without --confirm it only checks the backup (archive, database integrity, CA, secrets) and prints what it holds, changing nothing, like `tug restore run`',
    )
    .option(
      '--from-destination <url>',
      'restore the newest control backup stored in this backup destination, such as s3:https://s3.example.com/bucket/tug-backups; the credential variables come from --env and the control password (from `tug backup password --control` on the old control) from --password-stdin or TUG_CONTROL_BACKUP_PASSWORD',
    )
    .option(
      '--env <name>',
      'credential variable of the destination, such as AWS_ACCESS_KEY_ID (repeat or comma-separate for several); each value is read from the variable of that name in your environment, else from a line on stdin',
      collectList,
      [],
    )
    .option(
      '--from-file <file>',
      'restore an archive saved on this machine (for example by `control backup -o`): it is uploaded to the control host, so it does not have to be copied there first',
    )
    .option(
      '--snapshot <id>',
      'with --from-destination, restore this snapshot id from `tug control backup list` instead of the newest one',
    )
    .option(
      '--password-stdin',
      'read the control password from the first line of stdin, as `docker login --password-stdin` does; the destination credentials must then be in the environment (--env names them), so stdin has one meaning',
    )
    .option('--confirm', 'apply the restore; without it the backup is only checked')
    .action(
      async (
        artifactRef: string | undefined,
        o: {
          confirm?: boolean;
          fromDestination?: string;
          env: string[];
          snapshot?: string;
          passwordStdin?: boolean;
          fromFile?: string;
        },
      ) => {
        // Like `tug restore run`, a restore that is not confirmed is a preview: it checks and changes nothing.
        const verify = !o.confirm;
        if (o.fromFile) {
          if (artifactRef || o.fromDestination || o.snapshot || o.env.length)
            throw new Error(
              '--from-file takes no archive path, --from-destination, --snapshot or --env',
            );
          if (!(await fsp.stat(resolvePath(rt, o.fromFile)).catch(() => null)))
            throw new Error(`${o.fromFile} does not exist`);
          return withProgress(
            rt,
            verify ? 'Verifying control-plane backup' : 'Restoring control-plane backup',
            async () => {
              const result = await upload(
                rt,
                `/api/v1/control/restore?${verify ? 'verify=1' : 'confirm=1'}`,
                o.fromFile!,
              );
              if (verify) err(rt, PREVIEW_NOTE);
              noteRestart(rt, result);
              print(rt, result);
            },
          );
        }
        if (o.snapshot && !o.fromDestination)
          throw new Error('--snapshot goes with --from-destination');
        if (Boolean(artifactRef) === Boolean(o.fromDestination))
          throw new Error('name an archive path, or use --from-file or --from-destination <url>');
        if (artifactRef && o.env.length) throw new Error('--env goes with --from-destination');
        if (o.passwordStdin && !o.fromDestination)
          throw new Error('--password-stdin goes with --from-destination');
        // The password is never an argument: stdin with --password-stdin, else the environment. Without the flag a
        // missing value is still read from stdin after the credential values, as `backup destination set` reads them.
        let values: Record<string, string> | undefined;
        if (o.fromDestination && o.passwordStdin) {
          const missing = o.env.filter((name) => rt.env[name] === undefined);
          if (missing.length)
            throw new Error(
              `with --password-stdin, set ${missing.join(', ')} in the environment: stdin carries only the password`,
            );
          const password = (await readStdin(rt)).split(/\r?\n/).find((line) => line.length > 0);
          if (!password) throw new Error('expected the control password on stdin');
          values = {
            ...Object.fromEntries(o.env.map((name) => [name, rt.env[name]!])),
            [CONTROL_PASSWORD_VARIABLE]: password,
          };
        } else if (o.fromDestination) {
          values = await readEnvValues(rt, [...o.env, CONTROL_PASSWORD_VARIABLE]);
        }
        const fromDestination =
          o.fromDestination && values
            ? {
                url: o.fromDestination,
                env: Object.fromEntries(o.env.map((name) => [name, values[name]])),
                password: values[CONTROL_PASSWORD_VARIABLE],
                ...(o.snapshot ? { snapshot: o.snapshot } : {}),
              }
            : undefined;
        return withProgress(
          rt,
          verify ? 'Verifying control-plane backup' : 'Restoring control-plane backup',
          async () => {
            const result = await request(rt, 'POST', '/api/v1/control/restore', {
              artifactRef,
              fromDestination,
              confirm: Boolean(o.confirm),
              verify,
            });
            if (verify) err(rt, PREVIEW_NOTE);
            noteRestart(rt, result);
            print(rt, result);
          },
        );
      },
    );
}
