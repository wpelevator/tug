import { formatDoctor, formatEvents } from '../observe-format.ts';
import type { DoctorReport, EventRow } from '../observe-format.ts';
import { selectNode } from './selection.ts';
import type { Command } from 'commander';
import { errMessage } from '../../errors.ts';
import {
  HYBRID_KEY_EXCHANGE,
  caTrustCode,
  describeCaMismatch,
  probeKeyExchange,
  probeServerCertificate,
  supportsHybridKeyExchange,
  tlsRuntimeVersions,
} from '../../pki.ts';
import { formatStatus } from '../status.ts';
import type { StatusResponse } from '../status.ts';
import { loadCfg, print, request, runCapture, waitForCommand } from './context.ts';
import type { CommonOpts } from './context.ts';
import { out } from '../runtime.ts';
import type { CliRuntime } from '../runtime.ts';

/** Why `tug doctor` does not fail on a machine with no Docker daemon. */
export const LOCAL_DOCKER_SKIP = 'needed only for --build-local';

/**
 * The `key_exchange` check of `tug doctor`. With `negotiated`, the group a connection to control used, it reports what
 * actually happened, so a classical group fails whichever side lacks ML-KEM. Without it (control unreachable, or a runtime
 * that does not report groups) it falls back to whether this runtime offers the hybrid group. It tests the running
 * process, since `node` on PATH can be a different runtime.
 */
/**
 * The `key_exchange` doctor check. `negotiated` is the group a verified connection to control used, null when that
 * connection succeeded but the runtime did not report the group, and undefined when control could not be reached. Any
 * ML-KEM group (`X25519MLKEM768`, `SecP256r1MLKEM768`, `MLKEM1024`, ...) counts as post-quantum.
 */
export function keyExchangeCheck(options: {
  negotiated?: string | null;
  supported: boolean;
  versions: { node?: string; openssl?: string };
}): { name: string; ok: boolean; output?: string; error?: string; skipped?: string } {
  const { negotiated, supported, versions } = options;
  const name = 'key_exchange';
  const runtime = `Node ${versions.node ?? 'unknown'}, OpenSSL ${versions.openssl ?? 'unknown'}`;
  const recordable =
    'classical key exchange that a future quantum computer can decrypt from a recording';
  if (negotiated && /MLKEM/i.test(negotiated))
    return { name, ok: true, output: `${negotiated} with control (${runtime})` };
  if (negotiated)
    return {
      name,
      ok: false,
      error: supported
        ? `control negotiated ${negotiated}, ${recordable}; this machine offers ${HYBRID_KEY_EXCHANGE}, so control's runtime does not, or something between them terminates TLS: upgrade control with tug control upgrade`
        : `control negotiated ${negotiated}, ${recordable}; ${runtime} cannot offer ${HYBRID_KEY_EXCHANGE}: run tug on Node 24.19+`,
    };
  if (!supported)
    return {
      name,
      ok: false,
      error: `${runtime} cannot offer ${HYBRID_KEY_EXCHANGE}, so connections to control use ${recordable}; run tug on Node 24.19+`,
    };
  if (negotiated === null)
    return {
      name,
      ok: true,
      output: `${HYBRID_KEY_EXCHANGE} offered (${runtime}); the runtime did not report the group control chose`,
    };
  return {
    name,
    ok: true,
    skipped: `not verified: control unreachable; this machine offers ${HYBRID_KEY_EXCHANGE} (${runtime})`,
  };
}

export function registerObserve(rt: CliRuntime, program: Command): void {
  program
    .command('status')
    .description('summarize projects, deployments and nodes')
    .option('--json', 'print the raw status as JSON for scripts')
    .action(async (o: { json?: boolean }) => {
      const status = await request<StatusResponse>(rt, 'GET', '/api/v1/status');
      out(rt, o.json ? JSON.stringify(status, null, 2) : formatStatus(status));
    });
  program
    .command('events')
    .description(
      'list recent events with the credential that caused each control action; defaults to the resolved project',
    )
    .option('--limit <n>', 'number of events', '100')
    .option(
      '--all',
      'list events across all projects (limited to your projects for scoped credentials)',
    )
    .option('--json', 'print the raw API result as JSON for scripts')
    .action(async (o: CommonOpts & { limit: string; all?: boolean; json?: boolean }) => {
      if (o.all && o.project) throw new Error('--all and --project cannot be combined');
      const cfg = loadCfg(rt);
      const project = o.all ? undefined : o.project || cfg.project;
      const query = `limit=${encodeURIComponent(o.limit)}${project ? `&project=${encodeURIComponent(project)}` : ''}`;
      const result = await request<{ events: EventRow[] }>(rt, 'GET', `/api/v1/events?${query}`);
      if (o.json) print(rt, result);
      else out(rt, formatEvents(result.events, { showProject: !project }));
    });
  program
    .command('doctor')
    .description(
      'check this machine and the control plane: certificate expiry, node connectivity and clock skew',
    )
    .option('--nodes', 'also run host diagnostics on every node through its agent and wait')
    .option('--node [name]', 'run host diagnostics on one node through its agent and wait')
    .option('--timeout <seconds>', 'wait timeout for node diagnostics', '60')
    .option('--json', 'print the full diagnostics document as JSON for scripts')
    .action(
      async (o: { nodes?: boolean; node?: string | boolean; timeout: string; json?: boolean }) => {
        if (o.nodes && o.node) throw new Error('--nodes and --node cannot be combined');
        if (o.node === true) o.node = await selectNode(rt);
        const cfg = loadCfg(rt);
        // Started first and awaited after the local checks, so an unreachable control costs one timeout, not two in a row.
        const keyExchange: Promise<string | null | undefined> = cfg.credential
          ? probeKeyExchange(cfg.credential, cfg.controlUrl).catch(() => undefined)
          : Promise.resolve(undefined);
        const local: {
          name: string;
          ok: boolean;
          output?: string;
          error?: string;
          skipped?: string;
        }[] = [];
        for (const [name, cmd, args] of [
          ['node', 'node', ['--version']],
          ['docker', 'docker', ['version', '--format', '{{.Server.Version}}']],
        ] as [string, string, string[]][]) {
          try {
            local.push({ name, ok: true, output: (await runCapture(rt, cmd, args)).trim() });
          } catch (e) {
            // The operator's Docker daemon builds images only for `deploy --build-local`, so its absence is not a problem.
            if (name === 'docker') local.push({ name, ok: true, skipped: LOCAL_DOCKER_SKIP });
            else local.push({ name, ok: false, error: errMessage(e) });
          }
        }
        // A failed probe is reported by the control checks below; the key exchange check then says it is not verified.
        local.push(
          keyExchangeCheck({
            negotiated: await keyExchange,
            supported: supportsHybridKeyExchange(),
            versions: tlsRuntimeVersions(),
          }),
        );
        let controlDiagnostics:
          { ok: boolean; checks?: { name: string; warnings?: string[] }[] } | undefined;
        try {
          controlDiagnostics = await request(rt, 'GET', '/api/v1/diagnostics');
        } catch (error) {
          // Name both fingerprints on a trust mismatch, so the operator can compare the credential with the server in one look.
          const code = caTrustCode(error);
          if (code && cfg.credential) {
            let presented: string;
            try {
              const cert = await probeServerCertificate(cfg.credential);
              presented = `, server presented ${cert.issuer} leaf ${cert.leafFingerprint}`;
            } catch {
              presented = ', no TLS answer from the control address';
            }
            local.push({
              name: 'control_server_cert',
              ok: false,
              error: `${describeCaMismatch(cfg.credential, cfg.controlUrl ?? cfg.credential.url)} (${code}${presented})`,
            });
          } else {
            throw error;
          }
        }
        const warnings = (controlDiagnostics?.checks ?? []).flatMap(
          (check: { name: string; warnings?: string[] }) =>
            (check.warnings ?? []).map((warning) => `${check.name}: ${warning}`),
        );
        const output: {
          ok: boolean;
          warnings?: string[];
          local: typeof local;
          control: unknown;
          nodeDiagnostics?: unknown;
        } = {
          ok:
            local.every((c) => c.ok) &&
            Boolean(controlDiagnostics) &&
            (controlDiagnostics?.ok ?? false),
          ...(warnings.length && { warnings }),
          local,
          ...(controlDiagnostics
            ? { control: controlDiagnostics }
            : {
                control: { ok: false, error: 'control diagnostics unavailable (see local checks)' },
              }),
        };
        if (o.nodes || o.node) {
          const queued = await request<{ commands: { commandId: string; nodeId: string }[] }>(
            rt,
            'POST',
            '/api/v1/diagnostics/nodes',
            { node: o.node || null },
          );
          const commands = [];
          for (const command of queued.commands) {
            const finished = await waitForCommand(rt, command.commandId, Number(o.timeout));
            commands.push({
              nodeId: command.nodeId,
              state: finished.state,
              result: JSON.parse(finished.result_json || '{}'),
            });
          }
          output.nodeDiagnostics = { commands };
          if (commands.some((command) => command.state !== 'succeeded')) output.ok = false;
        }
        if (o.json) print(rt, output);
        else out(rt, formatDoctor(output as DoctorReport));
        if (!output.ok) rt.exitCode = 1;
      },
    );
}
