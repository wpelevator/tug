// Single source of truth for everything that crosses the control <-> agent boundary and for the
// desired-state shape persisted in `desired_states.state_json`. Types plus a few shared constants;
// control.ts, agent.ts, compose.ts and cli.ts all import from here.

import { deploymentLifecycle } from './db/lifecycles.ts';
import { activeStates, terminalStates } from './db/lifecycle.ts';
import type { HostResources } from './host-resources.ts';
import type { SignatureAlgorithm } from './pki.ts';

// ---- Compose input (what the operator deploys) -------------------------------------------------

export interface Placement {
  nodes?: string[];
  labels?: string[];
}

export interface HealthCheck {
  type: 'docker' | 'tcp' | 'http';
  port?: number | string;
  path?: string;
  /** http only: the `Host` header to send, for an app that serves several virtual hosts. */
  host?: string;
  /** http only: the status codes that pass (default: any 2xx). Redirects are not followed, so list a 301 to accept it. */
  expect?: number[];
  /** Duration: number (ms) or "2s" / "500ms" / "1m". */
  interval?: string | number;
  timeout?: string | number;
  retries?: number | string;
}

export type IngressTls = 'auto' | 'custom' | 'off';

/** `x-tug.ingress`: publish a service on a hostname through the managed Caddy edge. */
export interface IngressSpec {
  /**
   * The hostname, or a list of them: every name shares the route's upstreams and TLS mode (with `tls: custom` one
   * certificate must cover all of them). The first name is the route's primary, used in messages and to name the
   * custom certificate file.
   */
  host: string | string[];
  /** Container port (or the host port) of the service; must be published in the service's `ports`. */
  port: number;
  /** `auto` (ACME, default), `custom` (cert/key from project secrets) or `off` (plain HTTP). */
  tls?: IngressTls;
  /** Names of project secrets holding the PEM certificate chain and private key; required for `tls: custom`. */
  cert?: string;
  key?: string;
  /** Answer 503 for this host without reaching the service, for planned work. */
  maintenance?: boolean;
  /**
   * The ingress nodes that serve this route. Without it every ingress node does, so a host must resolve to each of
   * them. Name the nodes the host's DNS points at so the others do not request a certificate they cannot validate.
   */
  nodes?: string[];
}

/** What a backup captures: the output of a command run in a service, or the files of a volume. */
export type BackupType = 'command' | 'volume';

/** A restic keep policy; at least one key is required. */
export interface BackupRetention {
  last?: number;
  hourly?: number;
  daily?: number;
  weekly?: number;
  monthly?: number;
  yearly?: number;
}

/** `x-tug.backup` on a service or top-level volume, as an object. */
export interface BackupSpec {
  /** Five-field cron in UTC, or `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. */
  schedule?: string;
  retention?: BackupRetention;
  /** Seconds of deterministic per-target delay after the scheduled minute. */
  jitter?: number;
  /** Hard limit for one run, such as `30m` or `2h`. */
  timeout?: string | number;
  /** Memory limit of the restic helper container, such as `256m` (default `512m`). */
  memory?: string;
  /** Services only: run in the service's container; its standard output is the backup. A string runs through `sh -c`. */
  command?: string | string[];
  /** Services only: run in the service container to restore; the stored file arrives on its standard input. */
  restore?: string | string[];
  /** Services only: name of the file inside the snapshot (default `<service>.out`). */
  filename?: string;
  /** Services only: text that must appear in the last 4 KiB of output, so a command cut short is not kept as a good backup. */
  verify?: string;
  /** Volumes only: restic exclude patterns. */
  exclude?: string[];
  /** Services to hold during a restore. */
  writers?: string[];
}

export type BackupConfig = boolean | string | BackupSpec;

export type RolloutStrategy = 'recreate' | 'rolling';

/** `x-tug.rollout`: how a service is replaced on a new deployment. `recreate` (default) stops the old container and starts the new one. */
export interface RolloutSpec {
  strategy?: RolloutStrategy;
  /** How long the previous revision keeps running after the new one takes over (default `30s`); covers the ingress switch. */
  drain?: string | number;
}

/** The `x-tug` extension on a Compose service. */
export interface ServiceExtension {
  /** `true` builds the service on every deploy even when it also names an `image:` (otherwise the image wins). Needs `build:`. */
  build?: boolean;
  placement?: Placement;
  replicas?: number;
  global?: boolean;
  health?: HealthCheck;
  ingress?: IngressSpec;
  rollout?: RolloutSpec;
  backup?: BackupConfig;
}

/** The top-level `x-tug` extension of a Compose file. */
export interface ProjectExtension {
  /** `auto` creates a rollback deployment when a deployment fails on health; `manual` (default) only reports it. */
  rollback?: 'auto' | 'manual';
  /** Defaults for every `x-tug.backup` target; they enable nothing by themselves. */
  backup?: Pick<BackupSpec, 'schedule' | 'retention'>;
}

/** The `x-tug` extension on a top-level Compose volume. */
export interface VolumeExtension {
  type?: string;
  driver?: string;
  persistent?: boolean;
  placement?: Placement;
  backup?: BackupConfig;
}

export type BuildConfig =
  string | { context?: string; dockerfile?: string; [key: string]: unknown };
export type ComposeVolumeMount = string | { source?: string; [key: string]: unknown };

export interface ComposeService {
  image?: string;
  build?: BuildConfig;
  environment?: Record<string, unknown> | string[];
  volumes?: ComposeVolumeMount[];
  env_file?: string | string[];
  container_name?: string;
  deploy?: unknown;
  ports?: (
    string | number | { target?: number; published?: number | string; [key: string]: unknown }
  )[];
  extra_hosts?: string[] | Record<string, string>;
  depends_on?: string[] | Record<string, unknown>;
  'x-tug'?: ServiceExtension;
  [key: string]: unknown;
}

export interface ComposeVolume {
  'x-tug'?: VolumeExtension;
  [key: string]: unknown;
}

export interface ComposeFile {
  services: Record<string, ComposeService>;
  volumes?: Record<string, ComposeVolume>;
  'x-tug'?: ProjectExtension;
  [key: string]: unknown;
}

// ---- Desired state -----------------------------------------------------------------------------

export interface ImageArtifact {
  buildId: string;
  imageRef: string;
  imageId: string;
  platform: string;
  sha256: string;
  sizeBytes: number;
}
export interface LocalImageUpload {
  service: string;
  imageRef: string;
  imageId: string;
  platform: string;
  sha256: string;
  sizeBytes: number;
  field: string;
}

export interface ServiceSpec {
  artifact?: ImageArtifact;
  image?: string;
  build: BuildConfig | null;
  placement: Placement;
  replicas: number;
  health: HealthCheck | null;
}

export interface DesiredState {
  revision?: string;
  project: string;
  version: string;
  services: Record<string, ServiceSpec>;
  compose: ComposeFile;
}

// ---- Deployments -------------------------------------------------------------------------------

/** Deployment states during which a project is considered busy; derived from the transition table. */
export const ACTIVE_DEPLOYMENT_STATES = activeStates(deploymentLifecycle);
/** Deployment states a CLI wait loop stops on. */
export const TERMINAL_DEPLOYMENT_STATES = terminalStates(deploymentLifecycle);
export type { DeploymentState } from './db/lifecycles.ts';

// ---- Commands (control -> agent) ---------------------------------------------------------------

export type CommandType =
  | 'diagnostics.run'
  | 'service.restart'
  | 'logs.fetch'
  /** Payload `{ tail }`: the last lines of the node's managed Caddy container. */
  | 'ingress.logs'
  | 'volume.delete'
  | 'backup.check'
  | 'backup.run'
  | 'backup.restore'
  | 'backup.list'
  /** Payload a `BackupJobPayload`: `restic unlock` on the project's repository, which removes only locks that have gone stale. */
  | 'backup.unlock'
  /** Payload a `BackupJobPayload` with `maintain`: a weekly `prune` and `restic check` of the project's repository. */
  | 'backup.maintain'
  /** Payload a `BackupJobPayload` with `forget`: `restic forget` of tug's own safety snapshots. */
  | 'backup.forget'
  /** Payload `{project, restoreId, volume}`: removes the scratch volume of a finished scratch restore. */
  | 'restore.remove'
  /** Payload `{ commandId }`: stops that job on the node, whether it is queued or running. */
  | 'backup.cancel';

/** Commands whose helper containers need the backup destination's credentials. */
export const BACKUP_COMMAND_TYPES: readonly CommandType[] = [
  'backup.check',
  'backup.run',
  'backup.restore',
  'backup.list',
  'backup.unlock',
  'backup.maintain',
  'backup.forget',
];

/** `GET /agent/v1/backup/credentials`: environment for the restic helper of one running backup command. */
export interface BackupCredentialsResponse {
  env: Record<string, string>;
}

/** restic's exit code when it cannot lock the repository (0.17 and newer). Lock failures are classified by this code, never by wording. */
export const RESTIC_EXIT_LOCKED = 11;
/**
 * How long the CLI waits for `POST /api/v1/control/backups/run` to answer: control's 30 minute limit on one control
 * backup (`CONTROL_JOB_LIMIT_MS`, which includes the 10 minute `--retry-lock` wait) plus five minutes of slack. The
 * request answers only when the backup is done, so undici's default 300 s wait would end it while control still works.
 */
export const CONTROL_BACKUP_WAIT_MS = 35 * 60_000;

/** The reason of a hold placed by `tug deploy --hold`; a credential that may deploy may release it, see `POST /api/v1/holds/release`. */
export const DEPLOY_HOLD_REASON = 'deploy hold';
/** Why a backup job failed, when more than its message says; only `locked` exists. */
export type BackupCause = 'locked';
/**
 * What happened to retention in a run, which is `restic forget` with the target's policy: `ok`, `failed` (the
 * snapshot is safe, the old ones are not removed), or `external` (the destination is append-only and retention is the
 * operator's job, so tug did not try). `locked` marks a failure that was restic's lock exit code. The data of
 * forgotten snapshots is freed by the weekly `restic prune`, which is the maintenance job's (`BackupMaintenanceOutcome`).
 */
export interface BackupRetentionOutcome {
  state: 'ok' | 'failed' | 'external';
  /** Redacted restic message when `state` is `failed`. */
  message?: string;
  locked?: boolean;
}
/** Who prunes the destination: tug (`managed`, the default) or the storage side (`external`, for append-only servers). */
export type RetentionMode = 'managed' | 'external';

/** Why a command may be refused or a run marked missed; recorded on the run. */
export type BackupMissReason = 'node_offline' | 'control_down' | 'deadline';

export type JobPhase =
  | 'queued'
  | 'pulling'
  | 'checking'
  | 'dumping'
  | 'uploading'
  | 'forgetting'
  | 'restoring'
  | 'unlocking'
  | 'maintaining';

/** Payload of `backup.check`, `backup.run` and `backup.restore`. Restic credentials are never in a payload. */
export interface BackupJobPayload {
  runId: string;
  project: string;
  /** `service:db` or `volume:uploads`; empty for `backup.check`. */
  target: string;
  type: BackupType;
  /** The project's restic repository, `<destination>/<project>`. */
  repository: string;
  resticImage: string;
  /** Used as restic's `--host`, so each node keeps its own snapshot chain. */
  node: string;
  tags: string[];
  retention?: BackupRetention;
  /** `external`: the destination is append-only, so `restic forget` is skipped and reported as `retention.state: external`. */
  retentionMode?: 'external';
  /** `backup.maintain` only: prune the repository (skipped when false) and then check it, reading a subset of the data when `subset` is set. */
  maintain?: { prune: boolean; subset?: string };
  /** `backup.forget` only: the safety snapshots (tagged `trigger:pre-restore`) of the project to forget. */
  forget?: { snapshotIds: string[] };
  /** Command targets: what to run in the service's container, and how to name and check its output. */
  command?: {
    service: string;
    argv: string[];
    filename: string;
    verify?: string;
    /** Run in the service container with the snapshot's file on stdin when restoring. */
    restoreArgv?: string[];
  };
  /** Volume targets: the Docker volume to mount read-only; it must already exist on the node. */
  volume?: {
    name: string;
    dockerVolume: string;
    exclude?: string[];
  };
  limits: { memory: string; timeoutSec: number };
  restore?: { snapshotId: string; mode: 'in-place' | 'scratch'; scratchVolume?: string };
}

/** The result of one maintenance job: prune (when asked for) and `restic check`. */
export interface BackupMaintenanceOutcome {
  prune: 'ok' | 'skipped' | 'failed';
  check: 'ok' | 'failed';
  /** restic's closing words for whichever step failed. */
  message?: string;
  locked?: boolean;
  subset?: string;
}

export interface BackupJobResult {
  runId: string;
  snapshotId?: string;
  addedBytes?: number;
  totalBytes?: number;
  durationMs: number;
  resticVersion?: string;
  /** Repository state: `missing` only from the read-only `backup.check`; `backup.run` initializes instead. */
  repository?: 'ok' | 'initialized' | 'missing';
  warnings?: string[];
  /** What happened to retention; absent when the run applies none (a safety backup before a restore). */
  retention?: BackupRetentionOutcome;
  /** `backup.forget` only: the snapshots that were forgotten; a requested one that is not there is already gone. */
  forgotten?: string[];
  /** `backup.maintain` only: what the prune and the check found. `locked` marks a failure that was restic's lock exit. */
  maintenance?: BackupMaintenanceOutcome;
  /** `backup.unlock` only: repository locks before and after `restic unlock`. What is left is held by a live restic or is not stale yet. */
  unlock?: { before: number; after: number };
}

/** Live jobs in `StatusReport.jobs`, so control can tell "running" from "lost". */
/**
 * Who goes first when a node has more jobs than it runs at once: a restore and its safety backup (a site is down
 * while they wait), then a backup someone asked for, then scheduled ones.
 */
/** The error a cancelled job reports; control tells it from a failure (no automatic retry). */
export const JOB_CANCELLED = 'cancelled by an operator';

export type JobLane = 'restore' | 'manual' | 'scheduled';

export interface JobStatus {
  commandId: string;
  runId: string;
  phase: JobPhase;
  /** When the job started running, or, while `queued`, when it was queued on the node. */
  startedAt: string;
  bytes?: number;
  lane?: JobLane;
  /** While `queued`: the run (`bkr_…` or `rst_…`) it waits for. */
  waitingFor?: string;
}

/** A `commands` table row as delivered in `GET /agent/v1/work`. */
export interface Command {
  id: string;
  node_id?: string;
  project_id?: string | null;
  type: CommandType | (string & {});
  state?: string;
  payload_json?: string | null;
  /** Already-parsed payload; takes effect only when `payload_json` is not a string. */
  payload?: Record<string, unknown>;
  result_json?: string | null;
  attempts?: number;
  run_after?: string | null;
  deadline?: string | null;
  created_at?: string;
  updated_at?: string;
}

/** One diagnostic result; `warning` flags something to look at that does not fail the check. */
export interface DiagnosticCheck {
  name: string;
  ok: boolean;
  stdout?: string;
  stderr?: string;
  error?: string;
  warning?: string;
  /** Host resources, on the `host.resources` check only. */
  resources?: HostResources;
}

export type CommandResultPayload =
  | { checks: DiagnosticCheck[]; node: string }
  | { project: string; service: string; restarted: true }
  | { stdout: string; stderr: string }
  | { project: string; volume: string; deleted: true }
  | { project: string; restoreId: string; volume: string; removed: boolean }
  | BackupJobResult
  | { found: boolean }
  | { error: string; cause?: BackupCause };

export interface CommandResult {
  commandId: string;
  state: 'succeeded' | 'failed';
  result: CommandResultPayload;
}

// ---- Agent streaming channel (M5) --------------------------------------------------------------

/**
 * Messages sent by control over the agent-initiated WebSocket. The stream is authenticated during the HTTP
 * upgrade, so credentials never appear in the URL or a message. A wake is only a hint: the agent fetches the
 * authoritative state from `/agent/v1/work` and continues periodic polling if notifications are lost.
 */
/**
 * What this control can do on the agent socket beyond the wake hints and live sessions, listed in `ready`. An agent uses a
 * feature only when its control lists it: inside one major a newer agent may talk to an older control, which closes the
 * socket on a frame it does not know. A control that predates `features` lists none.
 */
export type StreamFeature = 'agent.event';
export const STREAM_FEATURES: StreamFeature[] = ['agent.event'];

export type StreamMessage =
  | { type: 'ready'; nodeId: string; cursor: number; features?: StreamFeature[] }
  | { type: 'work-available'; cursor: number; project?: string };

/** Live operations always resolve their project/service placement on control before reaching an agent. */
export type LiveRequest =
  | {
      operation: 'exec';
      project: string;
      service: string;
      node?: string;
      command: string[];
      interactive: boolean;
      tty: boolean;
      columns?: number;
      rows?: number;
      /** Run the command in a new container cloned from the service's, instead of in the running one. */
      oneOff?: boolean;
    }
  | {
      operation: 'logs';
      project: string;
      service: string;
      node?: string;
      follow: true;
      tail: number;
    }
  | { operation: 'ps'; project: string; node?: string }
  | { operation: 'inspect'; project: string; service: string; node?: string }
  /** The node's managed Caddy container, which belongs to no project, so it carries no project or service. */
  | { operation: 'ingress-logs'; node: string; follow: true; tail: number };
export const LIVE_MAX_FRAME_BYTES = 256 * 1024;
/** What one operator socket may hold unsent; the flow-control window keeps a session's output well below it. */
export const LIVE_MAX_BUFFERED_BYTES = 1024 * 1024;
/**
 * Credit, per session and direction, for bytes in flight end to end. Output: the agent stops reading a container's
 * stdout and stderr once this much `liveOutputCost` is unacknowledged, and resumes when the CLI's `live.ack` frames
 * bring it under half. Input: the CLI stops reading its stdin once this many bytes are unacknowledged by the agent's
 * `live.stdin-ack`, sent once the bytes are written into the container. Base64 and framing make 512 KiB of output at
 * most about 700 KB on the wire, under `LIVE_MAX_BUFFERED_BYTES`.
 */
export const LIVE_WINDOW_BYTES = 512 * 1024;
/** Fixed credit charged per output frame on top of its bytes, so many tiny frames cannot exceed the frame limits. */
export const LIVE_FRAME_COST = 256;
/** The credit one output frame carrying `bytes` decoded bytes consumes; the CLI acknowledges the same amount. */
export const liveOutputCost = (bytes: number): number => bytes + LIVE_FRAME_COST;
/** What an agent stream socket (shared by every session on the node) may hold unsent before it is dropped. */
export const LIVE_AGENT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
export const LIVE_MAX_SESSIONS = 64;
export const LIVE_START_TIMEOUT_MS = 10_000;
export type LiveInput =
  | { v: 1; type: 'live.stdin'; data: string }
  | { v: 1; type: 'live.stdin-end' }
  | { v: 1; type: 'live.resize'; columns: number; rows: number }
  | { v: 1; type: 'live.cancel' }
  /** The CLI consumed this much output credit (see `liveOutputCost`). */
  | { v: 1; type: 'live.ack'; bytes: number };
export type OperatorLiveFrame = { v: 1; type: 'live.open'; request: LiveRequest } | LiveInput;
export type AgentLiveCommand =
  | { v: 1; type: 'live.open'; sessionId: string; request: LiveRequest }
  | (LiveInput & { sessionId: string });
export type AgentLiveFrame =
  /** `flow`: the agent acknowledges stdin with `live.stdin-ack` and paces output by `live.ack` (2.0 agents). */
  | { v: 1; type: 'live.started'; sessionId: string; flow?: true }
  | { v: 1; type: 'live.stdin-ack'; sessionId: string; bytes: number }
  | { v: 1; type: 'live.output'; sessionId: string; stream: 'stdout' | 'stderr'; data: string }
  | { v: 1; type: 'live.result'; sessionId: string; result: unknown }
  | {
      v: 1;
      type: 'live.exit';
      sessionId: string;
      code: number | null;
      signal: string | null;
      cancelled: boolean;
      error?: string;
    };
export type OperatorLiveMessage =
  | { v: 1; type: 'live.started'; sessionId: string; node: string; flow?: true }
  | { v: 1; type: 'live.stdin-ack'; sessionId: string; bytes: number }
  | { v: 1; type: 'live.output'; sessionId: string; stream: 'stdout' | 'stderr'; data: string }
  | { v: 1; type: 'live.result'; sessionId: string; value: unknown }
  | { v: 1; type: 'live.exit'; sessionId: string; code: number }
  | { v: 1; type: 'live.error'; sessionId?: string; message: string };

/** What a `GET /api/v1/watch` subscriber hears about. `nodes` has no project: node connectivity is control-wide. */
export type WatchTopic = 'status' | 'nodes' | 'events' | 'backups' | 'restores';
export interface WatchChange {
  topic: WatchTopic;
  project?: string;
}
/** One row of the events table as `GET /api/v1/events` returns it, with its position in the log as `seq`. */
export interface WatchEvent {
  seq: number;
  id: string;
  project_id: string | null;
  deployment_id: string | null;
  node_id: string | null;
  level: string;
  type: string;
  message: string;
  metadata_json: string | null;
  created_at: string;
  actor: string | null;
}
/**
 * Frames control sends on `GET /api/v1/watch`, a WebSocket (`read` role, filtered to the credential's projects). They are
 * hints and new events, not state: the client refetches what a `watch.changed` names, and `GET /api/v1/status` stays
 * the truth. A client that falls behind is told to `watch.resync` or is disconnected, and reconnects.
 */
export type WatchFrame =
  | { v: 1; type: 'watch.ready'; cursor: number; version: string }
  | { v: 1; type: 'watch.changed'; changes: WatchChange[] }
  | { v: 1; type: 'watch.events'; events: WatchEvent[]; cursor: number }
  | { v: 1; type: 'watch.resync'; reason: string };

/** Response from the long-poll fallback used when a WebSocket cannot be established. */
export type WakeResponse = { type: 'work-available' | 'timeout'; cursor: number; project?: string };

// ---- GET /agent/v1/work ------------------------------------------------------------------------

export interface WorkResponse {
  serverTime: string;
  nodeId: string;
  desiredStates: DesiredState[];
  commands: Command[];
  retainedImages?: string[];
  /** Healthy cross-node endpoints per project and service; present only when service DNS is enabled. */
  serviceEndpoints?: ServiceEndpoints;
  /** Edge proxy config; present only for nodes marked as ingress nodes. */
  ingress?: IngressWork;
  /** Host addresses for published ports that name no host IP. */
  ports?: PortBinding;
  /** Per project, services that must stay stopped because a restore is rewriting their data. */
  holds?: Record<string, string[]>;
  /**
   * Present while control rotates its CA and this node still holds a certificate from the CA being retired: the
   * algorithm of the new CA, for the key the node sends to `POST /agent/v1/rekey`.
   */
  rekey?: { algorithm: SignatureAlgorithm };
}

/**
 * Where a node's published ports listen when a `ports` entry names no host IP. Entries with an
 * explicit host IP (including `0.0.0.0`) are never changed.
 */
export interface PortBinding {
  /** The node's `address` (an IP or a hostname the agent resolves); null binds to `127.0.0.1`. */
  address: string | null;
  /** Per project, services whose ingress port only the managed Caddy on this node dials; that port binds to `127.0.0.1`. */
  loopback: Record<string, string[]>;
}

// ---- Networking: service DNS and ingress -------------------------------------------------------

export interface ServiceEndpoint {
  node: string;
  address: string;
  /** Host port of the serving revision; set only for rolling services, whose port changes per revision. */
  port?: number;
}
/** project -> service -> endpoints of nodes whose copy of the service reports `serving`. */
export type ServiceEndpoints = Record<string, Record<string, ServiceEndpoint[]>>;

export interface IngressRoute {
  project: string;
  service: string;
  host: string;
  tls: IngressTls;
  /**
   * `host:port` upstreams, one per serving node (`127.0.0.1` for the ingress node itself). Empty when the
   * host has no serving upstream or is in maintenance: the edge then answers 503 itself.
   */
  upstreams: string[];
  /** Further declared names of `x-tug.ingress.host` (a list), served with `host` under the route's TLS mode. */
  hosts?: string[];
  /** Mapped domains (`tug domain add`) served on this route's upstreams; always automatic HTTPS. */
  aliases?: string[];
  /** The host is in `x-tug.ingress.maintenance`: an empty `upstreams` is then intended, not an outage. */
  maintenance?: boolean;
}

/** Edge config rendered by control for one ingress node. */
export interface IngressWork {
  caddyfile: string;
  /** Extra files for the Caddy container, keyed by path relative to `/etc/caddy` (custom TLS certs and keys). */
  files: Record<string, string>;
  routes: IngressRoute[];
  /** Routes control had to skip (no serving upstream, missing TLS secret), for operator visibility. */
  warnings: string[];
  /** Upstreams of a rolling candidate the node must dial before the app node switches traffic to it. */
  probes?: EdgeProbe[];
}

/** One TCP dial an ingress node makes to an app node's published port, as Caddy would. */
export interface EdgeProbe {
  id: string;
  host: string;
  port: number;
}

export interface EdgeProbeResult {
  id: string;
  ok: boolean;
  /** Why the dial failed, as the ingress node saw it. */
  error?: string;
}

/** POST /agent/v1/edge-check: an app node asks whether its ingress nodes can reach a rolling candidate. */
export interface EdgeCheckRequest {
  project: string;
  service: string;
  port: number;
}

export interface EdgeCheckResponse {
  /** False only on a definitive failure from at least one ingress node. */
  ok: boolean;
  /** Ingress nodes that dialed the candidate successfully. */
  reached: string[];
  /** Ingress nodes that could not dial it, with the reason. */
  failed: { node: string; error: string }[];
  /** Ingress nodes that did not answer in time, or that cannot probe. They do not fail the check. */
  unchecked: string[];
}

/**
 * What a client gets from the ingress node for one named host, observed by a TLS handshake against the node's own
 * Caddy: `issued` (a valid certificate that covers the host is served), `pending` (no usable certificate yet, so the
 * handshake fails) or `failed` (pending, and Caddy's log shows the latest issuance attempt for the host failing).
 */
export interface IngressHostTls {
  host: string;
  state: 'issued' | 'pending' | 'failed';
  /** When the host last changed state, so a long `pending` can be told from a new domain. */
  since: string;
  /** `issued` only: the certificate's expiry. */
  notAfter?: string;
  issuer?: string;
  /** Why it is not issued: the handshake error, or the latest issuance error from Caddy's log. */
  error?: string;
}

export interface IngressStatus {
  state: 'serving' | 'failed';
  /** sha256 of the applied Caddyfile and files. */
  configHash: string;
  routes: number;
  error?: string;
  /** Per named host with automatic HTTPS. Absent from agents that predate it: unknown, not issued. */
  tls?: IngressHostTls[];
  /** Set by agents that answer `work.ingress.probes`; control sends no probes to a node without it. */
  edgeProbe?: boolean;
  /** Answers to the probes of the work this report follows. */
  probeResults?: EdgeProbeResult[];
}

// ---- POST /agent/v1/status ---------------------------------------------------------------------

export type ProjectHealth = 'serving' | 'skipped' | 'failed';
export type RolloutState =
  | 'pending'
  | 'pulling'
  | 'starting'
  | 'health_checking'
  | 'serving'
  /** Stopped on purpose while a restore rewrites its data. */
  | 'held';

export interface ServiceState {
  rolloutState: RolloutState;
  image?: string;
  healthyAt?: string;
  /** Rolling services: published host port of the revision that is serving. */
  port?: number;
  /** Rolling services: hash identifying the serving revision. */
  rolloutRevision?: string;
  /** Rolling services: why the newest revision was rejected while this (older) one keeps serving. */
  rolloutError?: string;
  /** Rolling services: the serving revision fails its readiness probe. It stays routed until another endpoint can take over. */
  degraded?: string;
  /** Set when the container does not stay up: Docker keeps restarting it, or it exited with an error and stays down. */
  unstable?: string;
}

export interface ProjectStatus {
  project: string;
  observedVersion: string;
  observedRevision?: string;
  health: ProjectHealth;
  services?: string[];
  serviceStates?: Record<string, ServiceState>;
  error?: string;
}

export interface StatusReport {
  node: string;
  /** The agent clock when it sent the report (ISO 8601); control derives clock skew from it. */
  sentAt?: string;
  projects: ProjectStatus[];
  commandResults: CommandResult[];
  ingress?: IngressStatus;
  /** Backup jobs still running on this node; absent when none. */
  jobs?: JobStatus[];
}

// ---- GET /agent/v1/secrets ---------------------------------------------------------------------

export interface SecretsResponse {
  registryAuth?: Record<string, { username: string; password: string }>;
  secrets: Record<string, string>;
  versions: Record<string, number>;
}

// ---- POST /agent/v1/events ---------------------------------------------------------------------

export interface AgentEvent {
  projectId?: string | null;
  deploymentId?: string | null;
  level?: string;
  type?: string;
  message?: string;
  metadata?: Record<string, unknown>;
}

/** Sent by an agent over its stream socket instead of `POST /agent/v1/events` while the socket is open. */
export interface AgentEventFrame {
  v: 1;
  type: 'agent.event';
  events: AgentEvent[];
}

// ---- Node registration / enrollment ------------------------------------------------------------

export interface NodeInfo {
  id: string;
  name: string;
  address: string | null;
  labels?: string[];
  status: string;
  created_at: string;
  updated_at: string;
}

/** Body of `POST /api/v1/nodes/:name/identity`, posted by an admin with a CSR the node generated for its own key. */
export interface IdentityRequest {
  csr: string;
  /** `create` makes a new node (idempotent for the identical key); `replace` installs a new key on an existing node. */
  mode: 'create' | 'replace';
  address?: string;
  labels?: string[];
}

/** Response of `POST /api/v1/nodes/:name/identity` and `POST /agent/v1/enroll`. */
export interface IdentityResponse {
  node: NodeInfo;
  certificate: string;
  /** PEM CA certificate every client pins. */
  ca: string;
  /** Credential-free HTTPS origin the certificate is verified against. */
  url: string;
}

/** Body of `POST /agent/v1/enroll`, authenticated by the bootstrap certificate. Name and labels come from its row. */
export interface EnrollRequest {
  csr: string;
  address?: string;
}

/** Response of `POST /agent/v1/enroll`. */
export type EnrollResponse = IdentityResponse;

/** Body of `POST /agent/v1/renew`: a CSR for the node's existing key. */
export interface RenewRequest {
  csr: string;
}
export interface RenewResponse {
  certificate: string;
}

/** Body of `POST /agent/v1/rekey`: a CSR for a new node key of the algorithm `WorkResponse.rekey` names. */
export interface RekeyRequest {
  csr: string;
}
/** A certificate for the new key from control's current CA, and that CA, which the node pins from then on. */
export interface RekeyResponse {
  certificate: string;
  ca: string;
}

/** One of control's CAs, as `GET /api/v1/ca` reports it. */
export interface CaInfo {
  algorithm: SignatureAlgorithm;
  /** SHA-256 of the CA's SubjectPublicKeyInfo. */
  fingerprint: string;
  notAfter: string;
  /** The generated name control answers to for clients that pin this CA. */
  controlName: string;
}
/** Response of `GET /api/v1/ca`, and of the rotation routes. */
export interface CaStatus {
  current: CaInfo;
  /** The CA a rotation is retiring; null outside a rotation. */
  legacy: CaInfo | null;
  /** Principals that still hold certificates from the legacy CA; empty outside a rotation. */
  pending: { nodes: string[]; credentials: string[] };
}
/** Body of `POST /api/v1/ca/rotate`. */
export interface CaRotateRequest {
  algorithm?: SignatureAlgorithm;
}
/** Body of `POST /api/v1/ca/finish`: `force` drops the legacy CA even while principals still depend on it. */
export interface CaFinishRequest {
  force?: boolean;
}

/** Response of `POST /api/v1/nodes/enrollment-credential`: the bootstrap credential, usable once for `POST /agent/v1/enroll`. */
export interface EnrollmentCredentialResponse {
  credential: { v: 1; url: string; ca: string; cert: string; key: string };
  name: string;
  labels: string[];
  expiresAt: string;
}

/** Version-skew protocol constants, shared by the control, the CLI and the agents so the names cannot drift apart. */
/** The control stamps every response with its own version; clients judge their own against it on the first response. */
export const VERSION_STAMP_HEADER = 'x-tug-version';
/** Every request declares the calling process's version; the control refuses one newer than itself before handling. */
export const CLIENT_VERSION_HEADER = 'x-tug-client-version';
/** Marker in the control's skew-refusal body, telling the client its declination was a version-skew verdict. */
export const SKEW_CLIENT_NEWER = 'client-newer';

/** The control's own skew-refusal wording from a response body, or null when the body is not a skew refusal. */
export function skewRefusalMessage(text: string): string | null {
  let body: { error?: unknown; skew?: unknown } | null;
  try {
    body = JSON.parse(text) as { error?: unknown; skew?: unknown } | null;
  } catch {
    return null;
  }
  return body?.skew === SKEW_CLIENT_NEWER && typeof body.error === 'string' ? body.error : null;
}

/** The two integers a version-skew comparison runs on; null when the string is not at least `x.y` with finite parts. */
export function majorMinor(version: string): [number, number] | null {
  const parts = version.split('.');
  if (parts.length < 2 || parts.some((part) => part === '')) return null;
  const [major, minor] = parts.map(Number);
  return [major, minor].every(Number.isFinite) ? [major, minor] : null;
}

/** Plain major.minor ordering: -1 when `a` is older than `b`, 1 when newer, 0 when equal. */
export function compareMajMin(a: [number, number], b: [number, number]): -1 | 0 | 1 {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  return a[1] === b[1] ? 0 : a[1] < b[1] ? -1 : 1;
}

/**
 * The part of a version that signals a breaking change, by semver: the major from 1.0 on, and the whole `0.minor`
 * while the major is 0 (semver promises nothing for 0.x, so any minor may break). Within one compatibility key a newer
 * minor only adds, and a patch never changes what the control, CLI and agents say to each other.
 */
export function compatKey(version: [number, number]): [number, number] {
  return version[0] === 0 ? version : [version[0], 0];
}

/**
 * The one skew rule the control, CLI and agent share: compares compatibility keys, so only a difference that semver
 * calls breaking counts. -1 when `a` is on an older key than `b`, 1 when newer, 0 when they are compatible.
 */
export function compareCompat(a: [number, number], b: [number, number]): -1 | 0 | 1 {
  return compareMajMin(compatKey(a), compatKey(b));
}

/** The base64url-encoded JSON payload of TUG_JOIN_KEY. */
export interface JoinKey {
  v: 2;
  /** The bootstrap credential. */
  credential: { v: 1; url: string; ca: string; cert: string; key: string };
  name: string;
  /** Connect-only target (for example a tunnel); verification always uses the credential's public url. */
  connectUrl?: string;
}
