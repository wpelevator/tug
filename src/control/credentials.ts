import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Db, EnrollmentCredentialRow, NodeRow } from '../db/db.ts';
import { isUniqueViolation } from '../db/driver.ts';
import { id, now } from '../db/row.ts';
import { OPERATOR_MAX_LIFETIME_MS, identityUri } from '../pki.ts';
import type { Credential, Pki } from '../pki.ts';
import { CREDENTIAL_NAME_PATTERN, PROJECT_NAME_PATTERN, ROLES, isRole } from '../roles.ts';
import type { Role } from '../roles.ts';

export type RouteRole = Role | 'public';
const RANK: Record<Role, number> = { read: 1, deploy: 2, admin: 3 };

/** Name of the admin credential issued on the control host at installation. It is an ordinary named admin. */
export const ROOT_ACTOR = 'root';
/** Reserved actor for rollbacks control starts on its own. Credential names cannot contain a colon, so none can use it. */
export const AUTO_ROLLBACK_ACTOR = 'system:auto-rollback';
/** `last_used_at` is refreshed at most this often per credential, so reads do not turn into writes. */
const LAST_USED_INTERVAL_MS = 60_000;

/**
 * The single source of truth for who may call what. Every `/api/v1` route must appear here: createApp refuses to
 * register an unlisted route, and a test compares this table with the live router. docs/access-control.md mirrors this table.
 */
export const ROUTE_ROLES: Record<string, RouteRole> = {
  'GET /api/v1/live': 'deploy',
  'GET /api/v1/watch': 'read',
  'GET /api/v1/services': 'read',
  'GET /api/v1/projects': 'read',
  'GET /api/v1/deployments': 'read',
  'GET /api/v1/backup/snapshots': 'read',
  'GET /api/v1/holds': 'admin',
  'GET /api/v1/status': 'read',
  'GET /api/v1/version': 'read',
  'GET /api/v1/readyz': 'read',
  'GET /api/v1/metrics': 'read',
  'GET /api/v1/whoami': 'read',
  'GET /api/v1/events': 'read',
  'GET /api/v1/projects/:project': 'read',
  'GET /api/v1/deployments/:id': 'read',
  'GET /api/v1/volumes': 'read',
  'GET /api/v1/secrets': 'read',
  'GET /api/v1/vars': 'read',
  'GET /api/v1/vars/values': 'deploy',
  'GET /api/v1/domains': 'read',
  'POST /api/v1/projects': 'deploy',
  'POST /api/v1/deployments': 'deploy',
  'POST /api/v1/deployments/check': 'deploy',
  'POST /api/v1/deployments/retry': 'deploy',
  'POST /api/v1/deployments/:id/cancel': 'deploy',
  'POST /api/v1/rollback': 'deploy',
  'POST /api/v1/scale': 'deploy',
  'POST /api/v1/restart': 'deploy',
  'POST /api/v1/logs': 'deploy',
  'POST /api/v1/ingress/logs': 'admin',
  'GET /api/v1/ingress/tls': 'admin',
  'GET /api/v1/commands/:id': 'deploy',
  'POST /api/v1/secrets': 'admin',
  'POST /api/v1/registry/login': 'admin',
  'POST /api/v1/vars': 'deploy',
  'POST /api/v1/domains': 'deploy',
  'DELETE /api/v1/domains/:host': 'deploy',
  'DELETE /api/v1/secrets/:name': 'admin',
  'DELETE /api/v1/vars/:name': 'deploy',
  'DELETE /api/v1/volumes/:name': 'admin',
  'GET /api/v1/nodes': 'admin',
  'POST /api/v1/nodes/enrollment-credential': 'admin',
  'POST /api/v1/nodes/:name/identity': 'admin',
  'POST /api/v1/nodes/:name/disable': 'admin',
  'POST /api/v1/nodes/:name/address': 'admin',
  'POST /api/v1/nodes/:name/ingress': 'admin',
  'DELETE /api/v1/nodes/:name': 'admin',
  'POST /api/v1/backups/run': 'deploy',
  'POST /api/v1/backups/:id/cancel': 'deploy',
  'POST /api/v1/backups/unlock': 'admin',
  'POST /api/v1/backups/verify': 'admin',
  'GET /api/v1/backups': 'read',
  'POST /api/v1/restores': 'admin',
  'GET /api/v1/restores': 'read',
  'POST /api/v1/restores/:id/release': 'admin',
  'POST /api/v1/restores/:id/resume': 'admin',
  'POST /api/v1/restores/:id/cancel': 'admin',
  'POST /api/v1/restores/:id/remove': 'admin',
  'POST /api/v1/restores/expire-safety': 'admin',
  'GET /api/v1/backup/destination': 'admin',
  'POST /api/v1/backup/destination': 'admin',
  'DELETE /api/v1/backup/destination': 'admin',
  'POST /api/v1/backup/destination/check': 'admin',
  'GET /api/v1/backup/repository-password': 'admin',
  'POST /api/v1/control/backups/run': 'admin',
  'GET /api/v1/control/backups': 'admin',
  'GET /api/v1/control/backups/:id/download': 'admin',
  'POST /api/v1/images/prune': 'admin',
  'POST /api/v1/holds/release': 'deploy',
  'POST /api/v1/control/restore': 'admin',
  'GET /api/v1/diagnostics': 'admin',
  'POST /api/v1/diagnostics/nodes': 'admin',
  'POST /api/v1/credentials': 'admin',
  'GET /api/v1/credentials': 'admin',
  'DELETE /api/v1/credentials/:name': 'admin',
  // Every operator replaces its own credential, whatever its role: that is how a CA rotation reaches CI and teammates.
  'POST /api/v1/credentials/rotate': 'read',
  'GET /api/v1/ca': 'admin',
  'POST /api/v1/ca/rotate': 'admin',
  'POST /api/v1/ca/finish': 'admin',
};

/** The authenticated caller of an API request. `projects` is null when the credential is not project-scoped. */
export interface Actor {
  name: string;
  role: Role;
  projects: string[] | null;
}
export interface CredentialRow {
  id: string;
  name: string;
  key_hash: string;
  /** Fingerprint of the CA that certified the key; null for a credential issued before 5.0. */
  ca_hash: string | null;
  role: Role;
  projects_json: string | null;
  created_at: string;
  created_by: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}
export interface CredentialInfo {
  name: string;
  role: Role;
  projects: string[] | null;
  createdAt: string;
  createdBy: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** The principal behind a request, resolved from the client certificate and current database state. */
export type Identity =
  | { klass: 'node'; node: NodeRow }
  | { klass: 'operator'; actor: Actor; credentialId: string }
  | { klass: 'enroll'; row: EnrollmentCredentialRow };

declare module 'express-serve-static-core' {
  interface Request {
    identity?: Identity;
    actor?: Actor;
  }
}

const statusError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });
export const hasRole = (actor: Actor, required: Role): boolean =>
  RANK[actor.role] >= RANK[required];

/** Validates a credential request body, throwing a 400 error describing the first problem. */
export function parseCredentialRequest(body: unknown): {
  name: string;
  role: Role;
  projects: string[] | null;
  expiresAt: string;
} {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const { name, role, projects, expiresInSeconds } = input;
  if (typeof name !== 'string' || !CREDENTIAL_NAME_PATTERN.test(name))
    throw statusError(
      400,
      'credential name must be 1-64 letters, numbers, dots, underscores or hyphens, starting with a letter or number',
    );
  if (!isRole(role)) throw statusError(400, `role must be one of ${ROLES.join(', ')}`);
  let scope: string[] | null = null;
  if (projects !== undefined && projects !== null) {
    if (
      !Array.isArray(projects) ||
      !projects.length ||
      projects.length > 100 ||
      projects.some((p) => typeof p !== 'string' || !PROJECT_NAME_PATTERN.test(p))
    )
      throw statusError(
        400,
        'projects must be a nonempty list of valid project names, or omitted for all projects',
      );
    if (role === 'admin')
      throw statusError(
        400,
        'admin credentials manage the whole control plane and cannot be limited to projects',
      );
    scope = [...new Set(projects as string[])].sort();
  }
  let expiresAt: string = new Date(Date.now() + OPERATOR_MAX_LIFETIME_MS).toISOString();
  if (expiresInSeconds !== undefined && expiresInSeconds !== null) {
    if (
      typeof expiresInSeconds !== 'number' ||
      !Number.isSafeInteger(expiresInSeconds) ||
      expiresInSeconds < 1 ||
      expiresInSeconds > OPERATOR_MAX_LIFETIME_MS / 1000
    )
      throw statusError(400, 'expiresInSeconds must be a positive integer of at most one year');
    expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
  }
  return { name, role, projects: scope, expiresAt };
}

const info = (row: CredentialRow): CredentialInfo => ({
  name: row.name,
  role: row.role,
  projects: row.projects_json ? JSON.parse(row.projects_json) : null,
  createdAt: row.created_at,
  createdBy: row.created_by,
  lastUsedAt: row.last_used_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
});

/**
 * Creates an operator credential. Control generates the keypair, stores only the key hash and returns the credential once;
 * the certificate and the database row expire together.
 */
export async function createCredential(
  db: Db,
  pki: Pki,
  url: string,
  request: ReturnType<typeof parseCredentialRequest>,
  createdBy: string,
  options: { replace?: boolean } = {},
): Promise<CredentialInfo & { credential: Credential }> {
  const credentialId = id('cred');
  const lifetime = Math.min(Date.parse(request.expiresAt) - Date.now(), OPERATOR_MAX_LIFETIME_MS);
  const issued = await pki.issueClient(identityUri('operator', credentialId), lifetime, url);
  const expiresAt = issued.notAfter.toISOString();
  try {
    if (options.replace) {
      const existing = db.get<CredentialRow>(
        'SELECT * FROM operator_credentials WHERE name=?',
        request.name,
      );
      if (existing) {
        db.run(
          'UPDATE operator_credentials SET id=?,key_hash=?,ca_hash=?,role=?,projects_json=?,created_at=?,created_by=?,last_used_at=NULL,expires_at=?,revoked_at=NULL WHERE name=?',
          credentialId,
          issued.keyHash,
          pki.caFingerprint,
          request.role,
          request.projects ? JSON.stringify(request.projects) : null,
          now(),
          createdBy,
          expiresAt,
          request.name,
        );
        return {
          ...info(
            db.get<CredentialRow>('SELECT * FROM operator_credentials WHERE name=?', request.name)!,
          ),
          credential: issued.credential,
        };
      }
    }
    db.run(
      'INSERT INTO operator_credentials(id,name,key_hash,ca_hash,role,projects_json,created_at,created_by,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
      credentialId,
      request.name,
      issued.keyHash,
      pki.caFingerprint,
      request.role,
      request.projects ? JSON.stringify(request.projects) : null,
      now(),
      createdBy,
      expiresAt,
    );
  } catch (e) {
    if (isUniqueViolation(e))
      throw statusError(
        409,
        `credential name ${request.name} is already used (revoked credentials keep their names for the audit trail)`,
      );
    throw e;
  }
  return {
    ...info(
      db.get<CredentialRow>('SELECT * FROM operator_credentials WHERE name=?', request.name)!,
    ),
    credential: issued.credential,
  };
}

/**
 * Replaces a credential's key and certificate with new ones from the current CA, keeping its name, role, projects and
 * expiry. The old key stops working at once, so the caller must store the returned credential before anything else.
 */
export async function rotateCredential(
  db: Db,
  pki: Pki,
  url: string,
  credentialId: string,
): Promise<CredentialInfo & { credential: Credential }> {
  const row = db.get<CredentialRow>('SELECT * FROM operator_credentials WHERE id=?', credentialId);
  if (!row || row.revoked_at) throw statusError(404, 'credential not found');
  const lifetime = row.expires_at
    ? Math.min(Date.parse(row.expires_at) - Date.now(), OPERATOR_MAX_LIFETIME_MS)
    : OPERATOR_MAX_LIFETIME_MS;
  if (!(lifetime > 0)) throw statusError(400, 'credential has expired');
  const nextId = id('cred');
  const issued = await pki.issueClient(identityUri('operator', nextId), lifetime, url);
  // Conditional on the key the caller presented, so two concurrent rotations cannot both succeed.
  const changed = db.run(
    'UPDATE operator_credentials SET id=?,key_hash=?,ca_hash=?,expires_at=?,last_used_at=NULL WHERE id=? AND key_hash=?',
    nextId,
    issued.keyHash,
    pki.caFingerprint,
    issued.notAfter.toISOString(),
    row.id,
    row.key_hash,
  );
  if (!changed.changes) throw statusError(409, 'credential changed concurrently; retry');
  return {
    ...info(db.get<CredentialRow>('SELECT * FROM operator_credentials WHERE id=?', nextId)!),
    credential: issued.credential,
  };
}

export function listCredentials(db: Db): CredentialInfo[] {
  return db
    .all<CredentialRow>('SELECT * FROM operator_credentials ORDER BY created_at, name')
    .map(info);
}

/** Revokes a credential immediately. Returns false if no such credential exists; revoking twice keeps the first revocation time. */
export function revokeCredential(db: Db, name: string): boolean {
  const row = db.get<CredentialRow>('SELECT * FROM operator_credentials WHERE name=?', name);
  if (!row) return false;
  db.run(
    'UPDATE operator_credentials SET revoked_at=? WHERE id=? AND revoked_at IS NULL',
    now(),
    row.id,
  );
  return true;
}

/**
 * Resolves an operator certificate identity to an actor from current database state: the principal must exist, the
 * certificate's key must be the stored key, and the credential must be neither revoked nor expired.
 */
export function authenticate(db: Db, credentialId: string, keyHash: string): Actor | null {
  const row = db.get<CredentialRow>('SELECT * FROM operator_credentials WHERE id=?', credentialId);
  if (
    !row ||
    row.key_hash !== keyHash ||
    row.revoked_at ||
    (row.expires_at && row.expires_at <= now())
  )
    return null;
  // Best effort and throttled: bookkeeping failures must never fail authentication.
  if (!row.last_used_at || Date.parse(row.last_used_at) < Date.now() - LAST_USED_INTERVAL_MS)
    try {
      db.run('UPDATE operator_credentials SET last_used_at=? WHERE id=?', now(), row.id);
    } catch {
      /* Best-effort bookkeeping. */
    }
  return {
    name: row.name,
    role: row.role,
    projects: row.projects_json ? JSON.parse(row.projects_json) : null,
  };
}

/**
 * Which project a request targets: a name, `null` for control-wide data (admin only), or `undefined` when it cannot be
 * resolved (for example an unknown ID). Unresolvable targets are denied to scoped credentials without saying why, so they
 * cannot probe which IDs or projects exist.
 */
export type ProjectResolver = (
  req: Request,
) => string | null | undefined | Promise<string | null | undefined>;
export const bodyProject: ProjectResolver = (req) => String(req.body?.project || 'site');
export const queryProject: ProjectResolver = (req) => String(req.query.project || 'site');
const FORBIDDEN_PROJECT = 'forbidden: this credential may not access that project';

/** Throws 403 unless the actor may act on `project`. Used where the project is only known after the body is parsed. */
export function assertProject(actor: Actor, project: string): void {
  if (actor.projects && !actor.projects.includes(project))
    throw statusError(403, FORBIDDEN_PROJECT);
}

/** Builds the request guard: read the operator identity resolved by the class gate (401), check the role (403), then check project scope (403). */
export function createGuard() {
  return (required: Role, resolve?: ProjectResolver): RequestHandler =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const actor = req.identity?.klass === 'operator' ? req.identity.actor : null;
        if (!actor) {
          res.status(401).json({ error: 'unauthorized' });
          return;
        }
        if (!hasRole(actor, required)) {
          res.status(403).json({ error: `forbidden: this action requires the ${required} role` });
          return;
        }
        if (resolve) {
          const project = await resolve(req);
          if (project === null && !hasRole(actor, 'admin')) {
            res.status(403).json({ error: 'forbidden: this action requires the admin role' });
            return;
          }
          if (
            actor.projects &&
            (project === undefined || project === null || !actor.projects.includes(project))
          ) {
            res.status(403).json({ error: FORBIDDEN_PROJECT });
            return;
          }
        }
        req.actor = actor;
        next();
      } catch (error) {
        next(error);
      }
    };
}

/** Appends a control-originated audit event naming the acting credential. */
export function recordEvent(
  db: Db,
  event: {
    actor: string;
    type: string;
    message: string;
    project?: string | null;
    deploymentId?: string | null;
    metadata?: Record<string, unknown>;
  },
): void {
  db.run(
    'INSERT INTO events(id,project_id,deployment_id,node_id,level,type,message,metadata_json,created_at,actor) VALUES(?,?,?,?,?,?,?,?,?,?)',
    id('evt'),
    event.project ?? null,
    event.deploymentId ?? null,
    null,
    'info',
    event.type,
    event.message,
    JSON.stringify(event.metadata ?? {}),
    now(),
    event.actor,
  );
}
