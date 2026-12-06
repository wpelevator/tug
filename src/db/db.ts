import { connectNodeDb } from './node.ts';
import type { ConnectDb, Db } from './driver.ts';
export type { Db } from './driver.ts';
import path from 'node:path';
import { now } from './row.ts';
import { ensureDir } from '../files.ts';
import { addColumnIfMissing, assertSchemaSupported, migrate } from './migrate.ts';
import type { Migration } from './migrate.ts';
import { stateCheck } from './lifecycle.ts';
import {
  backupRunLifecycle,
  buildLifecycle,
  commandLifecycle,
  deploymentLifecycle,
  restoreLifecycle,
} from './lifecycles.ts';

// One composition point for all writable and snapshot connections.
export const { openDb, openAgentDb, openSnapshotDb } = databaseAccess(connectNodeDb);

function configure(db: Db, writable: boolean, initialize?: (db: Db) => void): Db {
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000;');
    if (writable) db.exec('PRAGMA journal_mode = WAL;');
    initialize?.(db);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      /* Preserve the initialization failure. */
    }
    throw error;
  }
}

// Row shapes for the tables the control plane and agent read back (columns mirror the DDL below).
export interface ProjectRow {
  id: string;
  name: string;
  current_deployment_id: string | null;
  created_at: string;
  updated_at: string;
}
export interface NodeRow {
  /** Immutable and random (`node_...`): never derived from the name and never reused after the node is removed. */
  id: string;
  name: string;
  address: string | null;
  ingress: number;
  ingress_status_json: string | null;
  status: string;
  labels_json: string | null;
  /** SHA-256 of the node key's SubjectPublicKeyInfo: the identity the node is authorized by. */
  key_hash: string | null;
  /**
   * The key a CA rotation is moving the node to: certified by the new CA and accepted alongside `key_hash` until the
   * node first connects with it, which promotes it. Null outside a rekey.
   */
  next_key_hash: string | null;
  /** Fingerprint of the CA that certified `key_hash`; null for a node certified before 5.0, by the CA it had then. */
  ca_hash: string | null;
  disabled_at: string | null;
  cert_not_after: string | null;
  last_renewed_at: string | null;
  last_seen_at: string | null;
  /** The node clock minus the control clock when its last status report arrived, in milliseconds (includes request latency). */
  clock_skew_ms: number | null;
  clock_observed_at: string | null;
  created_at: string;
  updated_at: string;
}
export interface EnrollmentCredentialRow {
  id: string;
  key_hash: string;
  name: string;
  labels_json: string | null;
  expires_at: string;
  revoked_at: string | null;
  /** Set when the key is consumed: the node created from it. Null while unconsumed. */
  node_id: string | null;
  /** The immutable node ID this key will create, assigned when the key is minted so the bootstrap flow signs a stable identity. */
  reserved_node_id: string;
  node_key_hash: string | null;
  created_at: string;
}
export interface DeploymentRow {
  id: string;
  project_id: string;
  version: string;
  state: string;
  created_at: string;
  updated_at: string;
  error_message: string | null;
  actor: string | null;
  /** JSON array of where each `${NAME}` value came from (`DeploymentValue[]`), never secret values. */
  values_json?: string | null;
}
export interface DesiredStateRow {
  id: string;
  project_id: string;
  deployment_id: string;
  version: string;
  state_json: string;
  created_at: string;
}
export interface NodeStatusRow {
  id: string;
  node_id: string;
  project_id: string;
  observed_version: string;
  status_json: string;
  health: string;
  updated_at: string;
}
export interface BackupScheduleRow {
  id: string;
  project_id: string;
  target: string;
  type: string;
  node_id: string | null;
  config_json: string;
  schedule: string;
  jitter_seconds: number;
  next_run_at: string;
  last_run_at: string | null;
  last_success_at: string | null;
  last_status: string | null;
  stale_notified_at: string | null;
  deployment_id: string | null;
  enabled: number;
  created_at: string | null;
  updated_at: string | null;
}

export interface BackupRunRow {
  id: string;
  schedule_id: string | null;
  project_id: string;
  target: string;
  type: string;
  node_id: string | null;
  command_id: string | null;
  trigger: string;
  state: string;
  scheduled_for: string | null;
  queued_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  snapshot_id: string | null;
  size_bytes: number | null;
  added_bytes: number | null;
  duration_ms: number | null;
  restic_version: string | null;
  error: string | null;
  actor: string | null;
  deployment_version: string | null;
  metadata_json: string | null;
}

export interface RestoreRunRow {
  id: string;
  project_id: string;
  target: string;
  node_id: string | null;
  snapshot_id: string;
  mode: 'in-place' | 'scratch';
  scratch_volume: string | null;
  safety_backup: number;
  safety_run_id: string | null;
  writers_json: string;
  state: string;
  command_id: string | null;
  actor: string | null;
  started_at: string | null;
  state_changed_at: string | null;
  finished_at: string | null;
  error: string | null;
}

export interface BackupDestinationRow {
  id: 'default';
  url: string;
  env_names_json: string;
  checked_at: string | null;
  check_result_json: string | null;
  updated_at: string;
}

export interface SecretRow {
  id: string;
  project_id: string;
  name: string;
  encrypted_value: string;
  version: number;
  created_at: string;
  updated_at: string;
}
export interface VolumeRow {
  id: string;
  project_id: string;
  name: string;
  type: string;
  driver: string | null;
  node_id: string | null;
  config_json: string;
  created_at: string;
  updated_at: string;
}
export interface CommandRow {
  id: string;
  node_id: string;
  project_id: string | null;
  type: string;
  state: string;
  payload_json: string | null;
  result_json: string | null;
  attempts: number;
  run_after: string | null;
  deadline: string | null;
  created_at: string;
  updated_at: string;
}
export interface LockRow {
  name: string;
  owner: string;
  expires_at: string;
  created_at: string;
}
/** What the agent last announced for a project's recreated services, so unchanged polls stay silent. */
export interface EventStateRow {
  project: string;
  fingerprint: string;
  phase: 'serving' | 'failed';
}
export interface AppliedStateRow {
  project: string;
  version: string;
  revision: string | null;
  applied_at: string;
  service_states_json: string;
  secret_versions_json: string;
}

/** Shared policy for every driver, including read-only restore validation. */
export function databaseAccess(connect: ConnectDb) {
  function openSnapshotDb(filename: string): Db {
    return configure(connect(filename, { readOnly: true }), false, (db) =>
      assertSchemaSupported(db, 'control', CONTROL_MIGRATIONS),
    );
  }

  async function openDb(filename: string): Promise<Db> {
    await ensureDir(path.dirname(filename));
    return configure(connect(filename, { readOnly: false }), true, (db) =>
      migrate(db, CONTROL_MIGRATIONS, { label: 'control', filename }),
    );
  }

  async function openAgentDb(filename: string): Promise<Db> {
    await ensureDir(path.dirname(filename));
    return configure(connect(filename, { readOnly: false }), true, (db) =>
      migrate(db, AGENT_MIGRATIONS, { label: 'agent', filename }),
    );
  }

  return { openDb, openAgentDb, openSnapshotDb };
}

/** Agent state: what it last applied and announced. */
const AGENT_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'baseline',
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS applied_state(
  project TEXT PRIMARY KEY,
  version TEXT,
  revision TEXT,
  applied_at TEXT,
  service_states_json TEXT,
  secret_versions_json TEXT
);
CREATE TABLE IF NOT EXISTS event_state(
  project TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  phase TEXT NOT NULL
);
`),
  },
];

/** Columns releases before 0.8 lacked on `nodes`; `CREATE TABLE IF NOT EXISTS` never added them to an existing table. */
const LEGACY_NODE_COLUMNS: readonly [string, string][] = [
  ['labels_json', 'TEXT'],
  ['key_hash', 'TEXT'],
  ['disabled_at', 'TEXT'],
  ['cert_not_after', 'TEXT'],
  ['last_renewed_at', 'TEXT'],
  ['clock_skew_ms', 'INTEGER'],
  ['clock_observed_at', 'TEXT'],
];

/**
 * Control state. Append a step for every schema change, never edit a released one (see docs/releases.md). Step 1 is the
 * schema of every release from 0.8; it creates a fresh database and brings an older one up to it.
 */
const CONTROL_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'baseline', up: baselineControl },
  {
    version: 2,
    name: 'project-domains',
    // Mapped domains are control state like secrets: a WordPress network's sites change without a deployment.
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS project_domains(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, service TEXT NOT NULL, host TEXT NOT NULL UNIQUE, created_at TEXT, created_by TEXT);
CREATE INDEX IF NOT EXISTS project_domains_project ON project_domains(project_id);
`),
  },
  {
    version: 3,
    name: 'project-vars',
    // Variables are visible deployment values kept beside secrets (`tug var`); each deployment records where its
    // values came from. The table is separate from `secrets` so no query that releases secrets can pick one up.
    up: (db) => {
      db.exec(`
CREATE TABLE IF NOT EXISTS project_vars(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, encrypted_value TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT, updated_at TEXT, UNIQUE(project_id, name));
`);
      addColumnIfMissing(db, 'deployments', 'values_json', 'TEXT');
    },
  },
  {
    version: 4,
    name: 'ca-rotation',
    // A CA rotation needs to know which principals still hold certificates from the CA it retires, and a node moves to
    // its new key in two steps so a crash on either side never locks it out. NULL means the CA in place before 5.0.
    up: (db) => {
      addColumnIfMissing(db, 'nodes', 'ca_hash', 'TEXT');
      addColumnIfMissing(db, 'nodes', 'next_key_hash', 'TEXT');
      addColumnIfMissing(db, 'operator_credentials', 'ca_hash', 'TEXT');
    },
  },
];

function baselineControl(db: Db): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, current_deployment_id TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, address TEXT, ingress INTEGER NOT NULL DEFAULT 0, ingress_status_json TEXT, status TEXT, labels_json TEXT, key_hash TEXT, disabled_at TEXT, cert_not_after TEXT, last_renewed_at TEXT, last_seen_at TEXT, clock_skew_ms INTEGER, clock_observed_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS enrollment_credentials(id TEXT PRIMARY KEY, key_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, labels_json TEXT, expires_at TEXT NOT NULL, revoked_at TEXT, node_id TEXT, reserved_node_id TEXT NOT NULL, node_key_hash TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS deployments(id TEXT PRIMARY KEY, project_id TEXT, version TEXT, state TEXT ${stateCheck(deploymentLifecycle)}, created_at TEXT, updated_at TEXT, error_message TEXT, actor TEXT);
CREATE TABLE IF NOT EXISTS desired_states(id TEXT PRIMARY KEY, project_id TEXT, deployment_id TEXT, version TEXT, state_json TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS node_statuses(id TEXT PRIMARY KEY, node_id TEXT, project_id TEXT, observed_version TEXT, status_json TEXT, health TEXT, updated_at TEXT, UNIQUE(node_id, project_id));
CREATE TABLE IF NOT EXISTS builds(id TEXT PRIMARY KEY, project_id TEXT, deployment_id TEXT, service TEXT, source_hash TEXT, image_ref TEXT, image_id TEXT, platform TEXT, sha256 TEXT, size_bytes INTEGER, artifact_path TEXT, state TEXT ${stateCheck(buildLifecycle)}, logs_path TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS secrets(id TEXT PRIMARY KEY, project_id TEXT, name TEXT, encrypted_value TEXT, version INTEGER, created_at TEXT, updated_at TEXT, UNIQUE(project_id, name));
CREATE TABLE IF NOT EXISTS volumes(id TEXT PRIMARY KEY, project_id TEXT, name TEXT, type TEXT, driver TEXT, node_id TEXT, config_json TEXT, created_at TEXT, updated_at TEXT, UNIQUE(project_id, name));
CREATE TABLE IF NOT EXISTS backups(id TEXT PRIMARY KEY, project_id TEXT, target TEXT, node_id TEXT, state TEXT, artifact_ref TEXT, metadata_json TEXT, created_at TEXT, completed_at TEXT);
CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, node_id TEXT, project_id TEXT, type TEXT, state TEXT ${stateCheck(commandLifecycle)}, payload_json TEXT, result_json TEXT, attempts INTEGER DEFAULT 0, run_after TEXT, deadline TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, project_id TEXT, deployment_id TEXT, node_id TEXT, level TEXT, type TEXT, message TEXT, metadata_json TEXT, created_at TEXT, actor TEXT);
CREATE INDEX IF NOT EXISTS events_project_created ON events(project_id, created_at);
CREATE TABLE IF NOT EXISTS operator_credentials(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, key_hash TEXT UNIQUE NOT NULL, role TEXT NOT NULL, projects_json TEXT, created_at TEXT, created_by TEXT, last_used_at TEXT, expires_at TEXT, revoked_at TEXT);
CREATE INDEX IF NOT EXISTS events_by_time ON events(created_at);
CREATE TABLE IF NOT EXISTS locks(name TEXT PRIMARY KEY, owner TEXT, expires_at TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS backup_destination(id TEXT PRIMARY KEY CHECK(id='default'), url TEXT NOT NULL, env_names_json TEXT NOT NULL, checked_at TEXT, check_result_json TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS backup_schedules(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL, node_id TEXT, config_json TEXT NOT NULL, schedule TEXT NOT NULL, jitter_seconds INTEGER NOT NULL, next_run_at TEXT NOT NULL, last_run_at TEXT, last_success_at TEXT, last_status TEXT, stale_notified_at TEXT, deployment_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT, UNIQUE(project_id, target));
CREATE TABLE IF NOT EXISTS backup_runs(id TEXT PRIMARY KEY, schedule_id TEXT, project_id TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL, node_id TEXT, command_id TEXT, trigger TEXT NOT NULL, state TEXT NOT NULL ${stateCheck(backupRunLifecycle)}, scheduled_for TEXT, queued_at TEXT, started_at TEXT, finished_at TEXT, snapshot_id TEXT, size_bytes INTEGER, added_bytes INTEGER, duration_ms INTEGER, restic_version TEXT, error TEXT, actor TEXT, deployment_version TEXT, metadata_json TEXT);
CREATE TABLE IF NOT EXISTS restore_runs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target TEXT NOT NULL, node_id TEXT, snapshot_id TEXT NOT NULL, mode TEXT NOT NULL, scratch_volume TEXT, safety_backup INTEGER NOT NULL DEFAULT 1, safety_run_id TEXT, writers_json TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL ${stateCheck(restoreLifecycle)}, command_id TEXT, actor TEXT, started_at TEXT, state_changed_at TEXT, finished_at TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS service_holds(project_id TEXT NOT NULL, service TEXT NOT NULL, reason TEXT NOT NULL, restore_id TEXT, created_at TEXT, PRIMARY KEY(project_id, service));
CREATE UNIQUE INDEX IF NOT EXISTS backup_runs_slot ON backup_runs(schedule_id, scheduled_for) WHERE trigger='schedule';
CREATE INDEX IF NOT EXISTS backup_runs_target ON backup_runs(project_id, target, finished_at);
`);
  for (const [column, definition] of LEGACY_NODE_COLUMNS)
    addColumnIfMissing(db, 'nodes', column, definition);
  const row = db.get('SELECT value FROM meta WHERE key = ?', 'schema_created_at');
  if (!row) db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'schema_created_at', now());
}
