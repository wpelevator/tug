# Troubleshooting

Start with three commands, from the directory that holds your `tug.yml`.

```sh
tug status
tug events
tug doctor --nodes
```

`status` shows the last report from each node, which can be stale, so it is not a live probe. `events` shows who did what and what failed, newest first. `doctor --nodes` runs host diagnostics through every connected agent and waits for the result. tug reads `tug.yml` only from the current directory and defaults to the `site` project unless you pass `--project`, set `TUG_PROJECT` or configure one, see [configuration precedence](cli.md#arguments-options-and-configuration).

## Find the message

| You see | What it means | Do |
| --- | --- | --- |
| `<service>: x-tug.<key> is not supported (supported: ...)` from `tug lint` or `tug deploy` | A misspelled or misplaced `x-tug` key. `rollback: auto` goes at the top level of `x-tug`, not under a service | Fix the key. See [Compose extensions](compose.md#supported-keys) |
| `no nodes match placement labels` | No node carries every label the service lists, or the matching nodes are stale | `tug node list`, then add the label with `tug node add --label` or fix `placement.labels` |
| `<service>: placement node <name> is not an enabled node` | The Compose file names a node that is missing or disabled | `tug node list`. Re-enable with `tug node replace <name>` or fix `placement.nodes` |
| `cannot resolve image <image>; check registry availability and project TUG_REGISTRY_AUTH credentials` | Control could not read the image's manifest | Check the tag exists. For a private registry, set `TUG_REGISTRY_AUTH`, see [private registries](control-plane.md#published-images-and-private-registries) |
| `deployment <id> is <state>; only a failed deployment can be retried` from `tug deploy --retry` | `--retry` runs the project's failed deployment again, and the current one has not failed | `tug status`. Deploy as usual when the project is healthy |
| `<service>: http 301 (a redirect is not followed ...)` from a health check | The probe never follows a redirect, and an app that serves several hostnames redirects the container IP | Point `path` at a URL that answers 200, or set `x-tug.health.host` and `expect`, see [Health checks](healthchecks.md#choose-a-check) |
| `<file> needs values that are not set on control: <NAME>` for a key you wrote as `environment: [NAME]` | A bare key is checked like `${NAME}` | `tug values` lists what is missing. Set it, or write `NAME: ""` for an empty value |
| A failed deployment stays failed after you fixed the cause and ran `tug restart` | `restart` restarts a running container and does not clear a failed rollout | `tug deploy --retry` |
| `<service> would start empty on a different node: its data does not move` | You moved a stateful service | Back it up, then deploy with `--move <service>` and restore. See [Move the database](migration.md#move-the-database) |
| `variable <NAME> is no longer set in project <project>; set it with tug var set and deploy again` | A rollback or deploy needs a variable that was removed | `tug var set <NAME> --value ...`, then deploy again |
| `custom TLS secret <name> not found in project <project>; set it with tug secret set first` | `tls: custom` names a secret that does not exist | `tug secret set <name> --from-file ...` |
| `<service>: ingress cannot reach the new revision on host port <port>: <node>: ETIMEDOUT dialing <address>:<port>` | An ingress node could not open a connection to the app node's published port, so the rolling candidate was removed and the old revision still serves | Allow the port range (`TUG_ROLLOUT_PORTS`, default `20000-20999`) from the ingress node to the app node in the host and provider firewalls, then deploy again |
| `timed out waiting for deployment <id>; it is still rolling out` | The wait ended, and the rollout continues on the nodes | `tug status`, or stop it with `tug deploy cancel <id>` |
| `the control URL <url> names no address of the control host` from `tug setup` | The URL is a NAT, elastic or floating IP, a load balancer or a tunnel, so setup will not guess where control listens. Without a terminal it changed nothing | Pass `--bind <private address>` (behind NAT, the address the public IP forwards to) or `--bind 0.0.0.0`, see [Where control listens](control-plane.md#where-control-listens) |
| `--bind <address> is not an address of the control host` from `tug setup` | Docker can bind only an address on one of the host's interfaces | Pick one of the addresses the message lists |
| `cannot assign requested address` in `docker logs tug-control-control-1` or when control fails to start after a reboot | Control is bound to an address that was missing when Docker started it, usually a VPN interface that comes up after Docker | `tug control restart` once the address is up, and order the VPN before Docker, see [Where control listens](control-plane.md#where-control-listens) |
| `<image> is not published yet` from `tug setup` or `tug node add` | A release publishes the npm package a few minutes before its image | Retry shortly, or pass `--image ghcr.io/wpelevator/tug:latest` |
| `ssh refused <host> because it could not verify the host key` after `Host key verification failed.` from `tug node add`, `tug control setup` or any other command that runs SSH | OpenSSH found a different key for the host in `~/.ssh/known_hosts`, which happens when a provider reuses an IP for a new server, or the host is unknown and there was no terminal to ask on. The connection itself worked | After checking that the server was rebuilt, `ssh-keygen -R <host>` and run the command again. For an unknown host, run `ssh <host>` once and accept the fingerprint. tug leaves `known_hosts` alone |
| `key_exchange` fails in `tug doctor` with `cannot offer X25519MLKEM768` | The Node.js running tug has an OpenSSL older than 3.5, so its connections to control use classical key exchange that can be recorded now and decrypted by a future quantum computer | Run tug on Node 24.19+ from nodejs.org on that machine or CI runner. A distribution's Node package can link the system OpenSSL, see [Cryptography](cryptography.md#key-exchange) |
| `key_exchange` fails in `tug doctor` with `control negotiated X25519` and `control's runtime does not` | This machine offers the hybrid group and control did not accept it, or a proxy between them terminates TLS | `tug control upgrade` to run control on the current image, and front control with TCP passthrough only ([Control plane](control-plane.md#authentication-and-pki)) |
| `key_exchange` shows `skip` with `not verified: control unreachable` | The probe connection to control failed, so the group is unknown; the control checks below say why | Fix the connection to control, then run `tug doctor` again |
| A command that connects to control fails with `this runtime (Node.js …, OpenSSL …) cannot use the ML-DSA keys and certificates of control's CA`, and `tug doctor` shows `control_connection` failing | The Node.js running tug cannot use ML-DSA: Node 22, or a Node package linked to an OpenSSL older than 3.5. Commands that do not connect to control still work | Run tug on Node 24.19+ from nodejs.org ([Cryptography](cryptography.md#signatures)) |
| `node add` or `node enroll` fails with `csr key must be ML-DSA-65, the algorithm of control's CA` (or `ECDSA P-256`) | The node made a key of the other algorithm. `node add` passes control's algorithm to the agent image, so this happens when `--image` names an image from before 5.0, which always makes P-256 keys | Leave out `--image`, or name a 5.0 or newer image |
| `tug doctor` warns `certificates: the control CA signs with ECDSA P-256` | The installation was created before 5.0. It keeps working, and its certificates are not post-quantum | Provision a new installation when you are ready ([Move an installation to ML-DSA-65](cryptography.md#move-an-installation-to-ml-dsa-65)) |
| `operation requires --node because placement is ambiguous` | The service runs on several nodes | Add `--node <name>` |
| `The control did not present a certificate signed by this credential's CA` | The credential file and the deployed control disagree about the CA | [Mismatches](#cli-control-version-or-credentialca-mismatches) |
| A message naming `tug control upgrade` or `npm i -g @wpelevator/tug@<version>` | CLI and control run different versions | [Mismatches](#cli-control-version-or-credentialca-mismatches) |

## Deploy fails or a service is unhealthy

```sh
tug status
tug events
tug logs web
```

Read the error `tug deploy` printed first. Then work down this list:

1. `tug logs <service>` shows why the container died or never became healthy. With several eligible nodes, add `--node <name>`.
2. A health check that never passes usually has the wrong `port` or `path`, or too few `retries` for a slow start. The failure names the request the agent made, with the container address, port, path and query, and ends with the last HTTP status or connection error, for example `web: http health check GET http://172.18.0.3:80/health failed after 10 attempts: web: http 404`. Request that URL path from inside the container to see what the app answers. The defaults are 10 attempts, 2 seconds apart. Raise `x-tug.health.retries` or `interval`, see [Health checks](healthchecks.md).
3. A missing variable or secret fails the deploy with the names and the command that sets them. `tug deploy --dry-run` lists every `${NAME}` and where its value comes from. When the missing name sits in an `x-tug.backup` command, it is usually a container variable that needs `$$` instead of `$`, see [Recipes](backups.md#recipes).
4. A service that cannot reach its dependency usually needs a `depends_on` with `condition: service_healthy`, or connection retries in the app.

**A deploy, rollback or control backup that sits queued** is waiting behind another build. Control runs one writer at a time, and a stuck build is killed after 30 minutes. `tug status` shows the deployment still building. `tug deploy cancel` marks it cancelled, but the build process itself ends only at that deadline, so a rollback can wait that long in the worst case.

**Several nodes registered:** every service needs placement. Moving a stateful service needs `--move` and a restore. Do not release held writers until you know the new volume holds the right data. See [Placement](placement.md) and [Move the database](migration.md#move-the-database).

## The service is running but the site is unreachable

```sh
tug doctor --nodes
tug node list
tug status
```

Check these in order:

1. **DNS** points at the ingress node's public IP.
2. **Ingress** is enabled: `tug node ingress <node>`. `tug doctor` flags an ingress node that is not `serving`, and `tug status` shows ingress warnings.
3. **Ports 80 and 443** are reachable from the internet, in the host firewall and the provider firewall. Without them automatic HTTPS cannot issue a certificate. Some provider images ship with `ufw` or `firewalld` active and tug does not change either: on Debian run `ufw allow 80/tcp` and `ufw allow 443/tcp`, on Rocky run `firewall-cmd --permanent --add-service=http --add-service=https` and `firewall-cmd --reload`. `tug ingress tls` shows which hosts have no certificate and why, `tug ingress logs <node>` shows Caddy's ACME attempts, and `tug doctor` fails `ingress_ports` for a port that does not answer from control and names the likely firewall and the fix ([Port reachability](ingress.md#port-reachability)), and fails the ingress check for a host that has gone ten minutes without a certificate. The certificate failure cannot tell a closed port from a DNS mistake, so the error text decides.
   Let's Encrypt stops validating a name after five failed attempts in an hour, so a site can stay without a certificate for up to an hour after you open the ports. Caddy retries by itself, and `curl -v` shows `tlsv1 alert internal error` until it succeeds.
4. **`x-tug.ingress.port`** is a published port of the service.
5. **A direct port** such as `8080` binds to the node's private address or loopback unless you wrote a host IP. Check the node address and the firewall. See [Ingress](ingress.md#set-up-ingress) and [published ports](networking.md#published-ports-private-by-default).

## A node is stale or cannot reach a service

```sh
tug node list
tug status
tug doctor --node app2
```

A node is `stale` after 60 seconds (`TUG_STALE_SECONDS`) without contacting control. That does not prove the machine is off.

- **From the node to control:** confirm it can open a connection to control on TCP 8443.
- **Between nodes:** agent-to-control mTLS is separate from application traffic. A node behind NAT can report to control while traffic between nodes still fails. Check the private node addresses, routes, firewall rules and the target's published host port.
- **Certificates:** if the node's certificate expired or its key is lost, see [Certificates](nodes.md#certificates-renewal-and-recovery).
- **Names:** cross-node names are not load-balanced DNS, and a change can recreate client containers. See [Networking](networking.md#cross-node-service-names).

## A backup failed or a restore was interrupted

```sh
tug backup list --check
tug events
tug restore list
```

For a failed backup, check the destination (`tug backup destination show`), the storage credentials, the target's placement and the repository password (`tug backup password`). Confirm the backup command works inside the running container and prints the `verify` text.

For an interrupted restore, the writers stay stopped and the project stays locked on purpose. Fix the cause, then run `tug restore resume <id>`. `tug restore release <id>` starts the writers anyway, even if the data is incomplete. Preview with `tug restore run <target>` (no `--confirm`) before you change data. See [Restore](backups.md#restore).

## Control is unreachable or lost

```sh
tug doctor
```

`doctor` checks the control URL, the network path to TCP 8443 and your operator credential. Then:

- **Re-addressed control:** [Moving the control plane](control-plane.md#moving-the-control-plane).
- **Lost host:** recover the off-host control archive before restoring workload data, see [Recover control on another host](control-plane.md#recover-control-on-another-host). A restore ends with `restartRequired: true`, and `tug control restart <ssh-target>` applies it.
- **`control restored; restart required`:** a restored control rejects requests until it restarts. Run `tug control restart <ssh-target>`.
- **Compromised credential or node:** [Lost or compromised something](control-plane.md#lost-or-compromised-something).

## CLI, control version or credential/CA mismatches

`exec`, `run`, `logs` and `ps` first list services through control, so a version or credential problem hits them first while `tug status` and `tug doctor` keep working. Work through the steps and stop at the first match.

1. **Run `tug doctor`.** It compares the credential's CA with the server certificate control presents and prints both fingerprints under `control_server_cert`. If that check fails, go to step 3.
2. **Read the version message.** The refusal names the fix:

| You see | It means | Do |
| --- | --- | --- |
| `tug control upgrade <control host> --yes` | Control is older than this CLI (control may say this itself when the CLI declares a newer version) | Upgrade control with that command |
| A warning naming `npm i -g @wpelevator/tug@<version>` | The CLI is older than control | Pin or upgrade the CLI |
| No version stamp in control's responses | An older control | Upgrade it with the same command |

   After any control upgrade, run `tug doctor` right away. An upgrade must preserve `/data/pki`, and `control upgrade` compares the CA before and after and fails if it changed. See [Upgrade control and nodes](upgrades.md).

3. **"The control did not present a certificate signed by this credential's CA".** The credential file and the deployed control disagree, so establish which side is canonical. Control's PKI lives at `/data/pki` inside its container (the `tug-control` volume), not on the host. `tug init` names credential files by CA fingerprint and never overwrites a file cast for another CA, so the previously working credential remains under `~/.config/tug/credentials/`. Flipping back to it is the least destructive fix: point `tug.local.yml` at it, or re-run `tug init <file>`. Never regenerate one side to "fix" the other before checking which CA control holds. On the control host, run `docker exec tug-control-control-1 cat /data/pki/ca.crt`.
4. **Verify after any control redeploy.** `tug status` should still list every project. Run `tug ps` and `tug exec <service> -- sh -c 'echo ok'` as an end-to-end check. `tug control upgrade` tags the previous control image `tug:rollback` itself, so `tug control upgrade --rollback` stays available.
