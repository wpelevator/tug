# Access control

Give CI or a teammate a credential limited by role and project, and revoke it when you are done.

```sh
tug credential create ci-site --role deploy --project site
tug credential list
tug credential revoke ci-site
```

`credential create` prints the credential once on stdout, with a reminder on stderr to store it. Only the key hash is stored, so a lost credential is replaced, not recovered. Use it anywhere a credential works: `TUG_CREDENTIAL=<credential> tug deploy`.

## Roles

Roles are cumulative.

| Role | Can do |
| --- | --- |
| `read` | Status, events, project and deployment records, volume listings, and secret and variable names (never values). No mutations |
| `deploy` | Everything in `read`, plus create projects, deploy, roll back, cancel deployments, restart services, fetch service logs, read command results, trigger project backups, and set, read and remove project variables (`tug var`), for its allowed projects |
| `admin` | Everything an operator can do: secrets, volumes, nodes, enrollment, backups and restores, diagnostics, control backups and credential management. Admin credentials cannot be limited to projects |

Setting and deleting secrets is `admin` only, and listing secret names is `read`. Variables are visible configuration versioned with each deployment, so `deploy` can set, read and remove them, and every change is audited with the credential's name. A name is either a secret or a variable in a project.

A `deploy` credential must be trusted with its workloads' secrets. `inspect` redacts environment values, but `exec` can read them and deployed code can disclose any secret it receives. Project scope limits API access to project records and does not isolate hosts or co-located projects. Current deployments can select shared nodes and request host bind mounts, external volumes, volume driver options and added capabilities. Treat deployment authors as administrators of the nodes they can select, and use separate hosts or control planes for mutually untrusted authors. See the [security audit](security-audit.md) for the demonstrated boundaries and outstanding fixes.

## Manage credentials

```sh
tug credential create ci-site --role deploy --project site --project blog --expires-in-days 90
tug credential create alice --role read
```

| Rule | Detail |
| --- | --- |
| Names | 1 to 64 letters, numbers, dots, underscores or hyphens. A revoked credential keeps its name so audit entries stay unambiguous, so choose a new name to replace it |
| Expiry | At most one year, which is the default. Expired credentials get `401` |
| `credential list` | Name, role, projects, creator, creation, last use, expiry and revocation time, never secrets. `last_used_at` refreshes at most once a minute in the background, so it is approximate |
| Revocation | Applies to the next request and closes live sessions within a second |
| Storage | Records (name, role, projects, key hash, expiry, revocation) live in the control database, so `tug control backup` includes them and `tug control restore` returns the credential set, including revocations, to the backup's state. Private keys are never stored on control |
| `root` | An ordinary named admin issued on the control host by `tug control setup`. Upgrades never reissue it. `tug control setup --recover-root` replaces only its key without the API. Prefer named admin credentials day to day |

To replace a credential, create a new name, verify it, update consumers, then revoke the old name. Keep at least one verified admin throughout. To give a credential a new key under the same name, its holder runs `tug credential rotate`: every role may rotate its own credential, which is how CI and teammates leave a CA that `tug control ca rotate` retires ([Cryptography](cryptography.md#move-an-installation-to-ml-dsa-87)). In CI, rotate with the secret in `TUG_CREDENTIAL` and store the printed credential as the new secret right away.

## Deploying from GitHub Actions

Create a project-scoped `deploy` credential and store it as a repository secret. The credential already carries the control plane's default address and CA.

```sh
tug credential create github-site --role deploy --project site
```

Add `TUG_CREDENTIAL` under the repository's Settings, Secrets and variables, Actions. With the GitHub CLI, `--raw` prints only the token, so nothing is copied by hand:

```sh
tug credential create github-site --role deploy --project site --raw | gh secret set TUG_CREDENTIAL
```

Then use a workflow like this:

```yaml
name: Deploy
on:
  push:
    branches: [main]

concurrency:
  group: deploy-site
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Deploy
        env:
          TUG_CREDENTIAL: ${{ secrets.TUG_CREDENTIAL }}
          TUG_PROJECT: site
        run: npx --yes @wpelevator/tug deploy -f docker-compose.yml --version "git-${GITHUB_SHA::12}"
```

- **Package name.** Run `npx @wpelevator/tug`, or `npm ci` first when the repository lists it as a dependency and then `npx tug`. The unscoped `tug` package on npm is someone else's, and `npx tug` without an installed dependency runs it.

- `deploy` waits for the rollout and fails the job when the deployment fails or times out. Add `--no-wait` to return at once.
- Services with `build:` and no `image:` upload the checkout for a remote build on control. A service with both deploys its `image:`, so a workflow that pushes the image first needs no build flag, and one that wants control to build adds `--build`. Add `--build-local` to build on the runner, which has Docker, and upload the images instead.
- Pin the CLI version (`@wpelevator/tug@<version>`) to match your control plane.
- The runner needs Node 24.19 or newer from nodejs.org, which `actions/setup-node` installs: its OpenSSL 3.5 verifies control's ML-DSA certificates and negotiates post-quantum key exchange. A runner image's own distribution Node can link an older OpenSSL and fail the handshake ([Cryptography](cryptography.md#signatures)).
- Rolling back from CI needs only the same credential: `npx @wpelevator/tug rollback`.

## Projects and scoping

A `read` or `deploy` credential created with `--project` may act only on those projects. Listings are filtered, not refused: `status` returns only allowed projects, their deployments and their node status, and `events` without `--project` returns only events of allowed projects. Events with no project, such as credential changes and node events, are hidden from scoped credentials. A credential without `--project` covers every project, including ones created later. `status` still lists node names and health to every credential, since placement names appear in Compose files.

## Audit trail

Every deployment and every control event records the acting credential name (`root` for the root credential). `tug events` and `GET /api/v1/events` return it as `actor`, and deployment records (`GET /api/v1/deployments/:id`, `tug status`) carry it too.

| Event | Notes |
| --- | --- |
| `deploy`, `rollback`, `cancel`, `restart` | Written when the action is published. A build that fails before publishing appears only in its deployment record, not as an event |
| `secret.set`, `secret.delete` | Never contain secret values |
| `credential.create`, `credential.revoke` | Never contain private keys. Shown in `tug events --all` because they belong to no project |
| `job.run` | From `tug run`: actor, service, node and command line. The command is left out of `GET /api/v1/events` and the `watch` frames (the message after the node, and `metadata.command`) for `read` credentials, because a secret typed as an argument would otherwise be readable by every viewer. The stored record is complete, and `deploy` and `admin` see it since they can already `exec` into the workload. Pass secrets through stdin or the workload's environment, not as arguments |
| `deployment.auto_rollback` | Rollbacks control starts itself (`x-tug: { rollback: auto }`, see [Compose extensions](compose.md#automatic-rollback)) are attributed to the reserved actor `system:auto-rollback`. Credential names cannot contain a colon, so no credential can use it |

Events written by agents have no `actor`.

## How authentication works

Control listens on one TLS port (default `8443`) and requires a client certificate from every peer. There is no plain HTTP listener, no unauthenticated route and no bearer token. Certificates are signed by control's private CA, and clients pin that CA and still verify the server name. A missing or foreign certificate fails the TLS handshake before any HTTP is parsed. After the handshake, a gate and then every request and WebSocket upgrade check the principal in the database, so revocation and key replacement apply to the next request.

The certificate's URI SAN names the identity class, which decides which routes the peer can reach at all:

| SAN | Class | May reach |
| --- | --- | --- |
| `tug:node:<id>` | Node (`<id>` is the immutable node ID, not the node name) | `/agent/v1/*`, including `POST /agent/v1/renew`, `POST /agent/v1/rekey` during a CA rotation, and the agent stream |
| `tug:operator:<id>` | Operator or CI | `/api/v1/*`, `/api/v1/live` and `/api/v1/watch`, subject to role and project scope |
| `tug:enroll:<id>` | Bootstrap | `POST /agent/v1/enroll` only |

A principal outside its class gets `403`. Authorization follows the public key, not the certificate: control stores the SHA-256 of each principal's SubjectPublicKeyInfo (`key_hash`) and accepts any CA-signed certificate for that key, so renewal signs another certificate for the same key. Replacing a key makes every certificate for the old key unusable at once.

## Endpoint table

This table is the contract. It mirrors `ROUTE_ROLES` in `src/control/credentials.ts`, `createApp` refuses to register a `/api/v1` route that is not listed there, and a test compares the table with the live router and with this page, so a new route cannot ship without a declared role.

The project column says how a scoped credential's allowed projects are checked: the project comes from the request body, the query string (default `site`), the path, or the stored record for the given ID. Admin-only routes are control-wide.

| Route | Role | Project check |
| --- | --- | --- |
| `GET /api/v1/projects` | `read` | Response is filtered to allowed projects |
| `GET /api/v1/services` | `read` | Query; service names and eligible placements only |
| `GET /api/v1/deployments` | `read` | Query; active deployments only |
| `GET /api/v1/backup/snapshots` | `read` | Query; successful catalog backups for target |
| `GET /api/v1/holds` | `admin` | Query; deployment move holds only |
| `GET /api/v1/status` | `read` | Response is filtered to allowed projects |
| `GET /api/v1/version` | `read` | None; reports control's own version |
| `GET /api/v1/metrics` | `read` | Project-scoped workload series; global node, writer and webhook metrics only for unscoped credentials |
| `GET /api/v1/readyz` | `read` | None; database read and writer age checks, without database error details |
| `GET /api/v1/whoami` | `read` | None; reports the caller's credential name, role and project scope |
| `GET /api/v1/events` | `read` | `project` query, or filtered to allowed projects; `after` follows the log by `seq`, and `cursor` is only ever from rows the caller can read |
| `GET /api/v1/watch` | `read` | WebSocket; hints and new events filtered to allowed projects |
| `GET /api/v1/projects/:project` | `read` | Path |
| `GET /api/v1/deployments/:id` | `read` | Deployment's project |
| `GET /api/v1/volumes` | `read` | Query; includes node name, persistence and referencing services |
| `GET /api/v1/secrets` | `read` | Query (names and versions only) |
| `GET /api/v1/vars` | `read` | Query (variable names and versions only) |
| `GET /api/v1/vars/values` | `deploy` | Query; variable names, versions and values, which the CLI interpolates when it prepares a deployment |
| `GET /api/v1/domains` | `read` | Query; mapped domains of the project |
| `POST /api/v1/projects` | `deploy` | Body `name` |
| `POST /api/v1/deployments` | `deploy` | Body or upload payload `project` |
| `POST /api/v1/deployments/check` | `deploy` | Body |
| `POST /api/v1/deployments/retry` | `deploy` | Body; runs the project's failed deployment again under a new revision |
| `POST /api/v1/deployments/:id/cancel` | `deploy` | Deployment's project |
| `POST /api/v1/rollback` | `deploy` | Body |
| `POST /api/v1/scale` | `deploy` | Body |
| `POST /api/v1/domains` | `deploy` | Body; maps a hostname to one of the project's ingress services |
| `DELETE /api/v1/domains/:host` | `deploy` | Query |
| `POST /api/v1/restart` | `deploy` | Body |
| `POST /api/v1/logs` | `deploy` | Body |
| `POST /api/v1/ingress/logs` | `admin` | Body; reads the managed Caddy container's output on an ingress node, which spans every project's hosts and, with `TUG_INGRESS_ACCESS_LOG`, their URLs and client IPs |
| `GET /api/v1/ingress/tls` | `admin` | Every ingress node's per-host TLS state, which names the hosts of every project |
| `GET /api/v1/live` | `deploy` | First WebSocket frame; an `ingress-logs` request needs `admin` |
| `GET /api/v1/watch` | `read` | WebSocket, one-way; every frame is filtered to allowed projects; 8 sockets per credential |
| `GET /api/v1/commands/:id` | `deploy` | Command's project; commands without a project (diagnostics) need `admin` |
| `POST /api/v1/backups/run` | `deploy` | Body `project` |
| `POST /api/v1/backups/:id/cancel` | `deploy` | Body `project`; stops a queued or running backup |
| `POST /api/v1/restores/:id/remove` | `admin` | Removes the scratch volume or the safety snapshot a restore left, see [Clean up after restores](backups.md#clean-up-after-restores) |
| `POST /api/v1/restores/expire-safety` | `admin` | Body `project` and `olderThan`; forgets the safety snapshots of restores older than that |
| `POST /api/v1/backups/unlock` | `admin` | Body `project`, or `control: true` for control's own repository; removes stale restic locks, see [Unlock a repository](backups.md#unlock-a-repository) |
| `POST /api/v1/backups/verify` | `admin` | Body `project`, or `control: true`, and optional `readDataSubset`; checks the repository in the background, see [Verify a repository](backups.md#verify-a-repository) |
| `GET /api/v1/backups` | `read` | Query `project` |
| `POST /api/v1/restores` | `admin` | Body `project`; without `confirm` it only returns the plan |
| `GET /api/v1/restores` | `read` | Query `project`; `state=interrupted` returns all interrupted restores |
| `POST /api/v1/restores/:id/release` | `admin` | Drops the holds of an interrupted restore |
| `POST /api/v1/restores/:id/resume` | `admin` | Runs an interrupted restore again |
| `POST /api/v1/restores/:id/cancel` | `admin` | Stops a restore waiting on its safety backup or restoring |
| `GET /api/v1/backup/destination` | `admin` | Control-wide; URL and variable names, never values |
| `POST /api/v1/backup/destination` | `admin` | Control-wide |
| `DELETE /api/v1/backup/destination` | `admin` | Control-wide |
| `POST /api/v1/backup/destination/check` | `admin` | Control-wide; starts a background check of the destination from control and from the nodes, and creates missing control-side repositories |
| `GET /api/v1/backup/repository-password` | `admin` | Query `project` prints that project's repository password; `control` prints the control repository password |
| `POST /api/v1/secrets` | `admin` | Control-wide |
| `POST /api/v1/registry/login` | `admin` | Body `project`, `host`, `username`, `password`; adds the host to `TUG_REGISTRY_AUTH` and keeps the others |
| `DELETE /api/v1/secrets/:name` | `admin` | Control-wide |
| `POST /api/v1/vars` | `deploy` | Body `project`; refuses a name that is a secret |
| `DELETE /api/v1/vars/:name` | `deploy` | Query `project` |
| `DELETE /api/v1/volumes/:name` | `admin` | Control-wide |
| `GET /api/v1/nodes` | `admin` | Control-wide |
| `POST /api/v1/nodes/:name/identity` | `admin` | Control-wide |
| `POST /api/v1/nodes/:name/disable` | `admin` | Control-wide |
| `POST /api/v1/nodes/:name/address` | `admin` | Control-wide |
| `POST /api/v1/nodes/enrollment-credential` | `admin` | Control-wide |
| `POST /api/v1/nodes/:name/ingress` | `admin` | Control-wide |
| `DELETE /api/v1/nodes/:name` | `admin` | Control-wide |
| `POST /api/v1/control/backups/run` | `admin` | Control-wide |
| `GET /api/v1/control/backups` | `admin` | Control-wide; the control backups on the host and the snapshots stored in the destination |
| `GET /api/v1/control/backups/:id/download` | `admin` | Control-wide; streams the archive of a backup made by `control backup` |
| `POST /api/v1/control/restore` | `admin` | Control-wide; JSON naming a server path or a destination, or an `application/gzip` body (`confirm=1` or `verify=1` in the query) for a local archive |
| `POST /api/v1/holds/release` | `deploy` | Body `project` and optional `services`; drops holds a deploy placed. A credential below `admin` releases only holds whose reason is `deploy hold` (placed by `tug deploy --hold`), and is refused with `403` when it names another; with no `services` it releases just the `deploy hold` ones. Move holds need `admin` |
| `POST /api/v1/images/prune` | `admin` | Control-wide; deletes build archives older than the kept deployments |
| `GET /api/v1/diagnostics` | `admin` | Control-wide |
| `POST /api/v1/diagnostics/nodes` | `admin` | Control-wide |
| `POST /api/v1/credentials` | `admin` | Control-wide |
| `GET /api/v1/credentials` | `admin` | Control-wide |
| `DELETE /api/v1/credentials/:name` | `admin` | Control-wide |
| `POST /api/v1/credentials/rotate` | `read` | The caller's own credential: a new key from the current CA, same name, role, projects and expiry. The old key stops working once the response is sent |
| `GET /api/v1/ca` | `admin` | Control-wide; the CA, and during a rotation the legacy CA and the nodes and credentials still on it |
| `POST /api/v1/ca/rotate` | `admin` | Control-wide; body `algorithm` (`ml-dsa-87`, the default, or `ecdsa-p256`). `409` while a rotation is in progress |
| `POST /api/v1/ca/finish` | `admin` | Control-wide; body `force`. `409` with `pending` while nodes or credentials still hold certificates from the legacy CA, unless `force` is set |

## Failures

| Status | Meaning |
| --- | --- |
| `401` | The certificate is unknown, revoked, expired, disabled, or its key is not the stored one. A missing or foreign certificate never gets this far, because the TLS handshake fails |
| `403` | The credential is valid but its role is too low (`forbidden: this action requires the deploy role`) or the project is outside its scope (`forbidden: this credential may not access that project`). The project message is identical whether the other project exists, whether a deployment or command ID exists, or whether the project name is valid, so a scoped credential cannot probe for projects or IDs |

## Limits

- A `deploy` credential can run any image or Compose configuration on the nodes of its projects, execute commands in those containers, and read their logs and Docker inspection data. Treat it as access to those nodes. Logs can contain whatever the application prints. Scope credentials to the projects they need and expire short-lived ones.
- Control-wide state (nodes, backups, diagnostics, credentials, secrets and volume deletion) is admin only. There is no per-project secret management role.
- Roles and project scopes are fixed at creation. To change them, create a new credential and revoke the old one. The proposal for finer grants, short-lived delegated sessions and approvals is in [Capabilities](capabilities.md), and none of it exists yet.
