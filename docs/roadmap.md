# Roadmap

This is the canonical statement of what tug is for, the shape of deployment it targets, and the milestones that get it there. A milestone that is being worked on gets a `plan-{task-name}.md` working file (see [AGENTS.md](../AGENTS.md)); when it lands, its lasting decisions move into the docs and its item here is checked off.

## Goal

Run a few Docker Compose applications across a handful of ordinary Linux VPSes from one small self-hosted control plane, without Kubernetes, a hosted PaaS or a cloud provider's API.

The operator this is for runs one to a few dozen sites on two to ten VPSes, deploys from a laptop or CI, and needs the day-2 jobs covered as well as the deploy: backups and restores, one-off commands such as `wp` CLI and database upgrades, logs, safe rollouts and rollbacks, and an audit of who changed what. Feature parity with other tools is not the goal; [uncloud](https://github.com/psviderski/uncloud) and Kamal are useful baselines for what operators expect (see [Positioning](#positioning)).

## Principles

1. **Compose stays the app format.** `docker compose up` works locally; `x-tug` adds deployment metadata, and Compose features that cannot work across nodes are rejected rather than half-supported ([Compose extensions](compose.md#not-supported)). Compose is the input, not the node runtime: nodes need only the Docker Engine ([M14](#m14--engine-api-agent)).
2. **Production runs immutable images.** Application code, including WordPress core, themes and plugins, ships inside an image built on control or on the operator's machine. Every image a deployment uses is pinned to a digest when the deployment is created ([M13](#m13--pinned-images-and-one-delivery-path-done)). Nothing is built or synced into a running node during reconciliation, so an image rollback restores the earlier image and configuration when retained artifacts remain available. It does not reverse database changes, uploads or external side effects.
3. **Agents reconcile desired state and only dial out.** Normal deploys need no SSH and no inbound port on nodes, so nodes behind NAT or a deny-all firewall work. Running containers keep serving while control is down.
4. **One writer.** Desired state, locks, secrets and history live in one control plane. This keeps ordering, rollback and audit simple; availability comes from control backups and, if needed later, a warm standby.
5. **Stateful things are pinned and backed up.** Databases and data volumes stay on their placement node unless the operator moves them, are never deleted by a deploy, and every first-class stateful service has a backup and restore path.
6. **Private by default.** Bind ports to the configured node address or loopback unless the operator explicitly requests a public bind. Reachability, firewalling and workload-traffic encryption depend on the operator's network; a private address alone is not an isolation guarantee.
7. **Start simple.** No distributed storage, no autoscaling, no bin-packing scheduler, no database failover. Single points of failure are allowed when they are documented. A single node needs nothing beyond Docker, the agent and control: ingress and other subsystems stay optional layers on top of that core, and multi-node workloads use the operator's existing network.

Non-goals: Kubernetes compatibility, provisioning VPSes through provider APIs, autoscaling, distributed block or file storage, database HA, a multi-tenant hosted control plane.

## Reference topology

These are the shapes tug is tested against and the ones the docs should steer people toward.

**Small: one node per site, or several sites per node.** App and database on the same node, the managed Caddy ingress on that node, data in local named volumes. This is what most WordPress sites need and what was validated first ([Real-host evaluation](real-host-evaluation.md)). Many sites per node is the common case, so clear project boundaries, ingress routing for many hostnames and per-site backups matter more than multi-node features. Project boundaries are not isolation between mutually untrusted workloads.

**Scaled WordPress (a possible future topology, not a validated support promise):**

```text
Internet -> ingress node (managed Caddy, TLS)
              | HTTP, over the operator's private network
              v
         app1, app2, app3: nginx + php-fpm, image with core/themes/plugins
              | uploads             | SQL / cache
              v                     v
         uploads store         db node (MariaDB), cache (Memcached)
         (S3-compatible or a file server you run, wp-content/uploads only)
```

- WordPress code is in the image (Bedrock or Composer style), so every app node runs exactly the deployed version and a rolling rollout or rollback swaps images atomically per node.
- Only `wp-content/uploads` is shared: preferably on S3-compatible object storage through an offload plugin, otherwise on a file server you run and mount with plain Compose `driver_opts`. PHP code is never served from a network file system, which avoids opcache stat latency, mixed versions during a sync and non-atomic rollbacks.
- Each app node serves its own static files with nginx next to php-fpm, and the ingress balances HTTP across app nodes. There is no FastCGI across hosts and no front node that needs the shared filesystem.
- The database, cache, uploads store and ingress are each single instances. Scaling the app tier adds PHP capacity, not availability; the docs say so, and backups are the recovery story.

The earlier specification (a front nginx speaking FastCGI to app nodes over a shared NFS docroot, with WordPress files synced to NFS on deploy) was dropped for the reasons above.

## Positioning

Keep the single-writer control plane rather than decentralizing it like uncloud. Deploy locks, ordered deployments and rollbacks, secret versions and build-then-deploy sequencing are simple and correct with one writer and hard to get right with several. Invest in what a central API makes easy and distributed control makes hard: deploy safety, scheduled backups with a catalog, auditability, CI automation and multi-operator access.

Alternatives considered:

- **uncloud** (decentralized, WireGuard mesh, container-routable networking, unregistry image push, rolling replacement one container at a time with health gating). Closest in spirit and the closest CLI peer. tug differs by having one control plane, agents that only dial out and no tug-owned workload overlay: multi-node traffic uses the operator's existing private network. tug's edge is deployment history, scoped CI credentials and guarded data restores in one centrally operated workflow.
- **Docker Swarm** overlaps tug's placement, reconciliation, rolling updates, secrets and node mTLS, and adds continuous task rescheduling, service DNS/VIPs, overlay networking and replicated managers. A single manager works; three tolerate one manager failure. Manager and overlay connectivity must be available on the private network, which can be a suitable VPN behind NAT. tug instead integrates source builds, registry-free application image delivery, managed HTTPS, actor-attributed deployment history, scoped operator access and workload backup/restore. Docker has events and supports authorization plugins, so those tug advantages concern the built-in application workflow. Not adopted; it remains the yardstick for how much tug should build itself. See the source-linked [Docker Swarm comparison](swarm-comparison.md) for implemented differences, failure behavior and workload fit.
- **Kamal** pushes over SSH with no control plane. Simpler, but no reconciliation, no central audit or scoped CI credentials, and no state for scheduled jobs such as backups. It centres on one primary app with separately managed accessories, where tug keeps a multi-service Compose project.
- **Coolify** and **Dokploy** are browser-first: Git integration, templates, team roles, domain management and managed backups (Dokploy's cover named volumes to S3). Both run Compose resources through Docker Compose. Dokploy is the closest browser-first peer for stateful Compose stacks. tug's edge is a direct local CLI and CI workflow, health-gated rollout for eligible Compose services, guarded restores and retained build archives for rollback without a registry. A product layer like theirs belongs in a client of the controller, not in it ([Consoles](consoles.md)).
- **Dokku** is a Git-push, Heroku-style path with buildpacks or Dockerfiles, deployment checks and datastore plugins. tug starts from a Compose stack and brings placement, image delivery and data recovery into the same workflow.
- **Docker Compose over SSH** has the fewest moving parts and exact Compose semantics, and suits a stable single-server app that already has deploy and backup scripts. tug replaces those scripts with release history, rollback, ingress, credentials, scheduled backups and restore coordination.

The peer summaries above were last compared against each tool's own documentation on 2026-11-09 (Coolify, Dokploy, Dokku and Compose through an outside product review); they compare documented workflows, not measured performance or cost. Re-check uncloud's releases at the start of each milestone; baseline rechecked on 2026-11-09: [v0.22.0](https://github.com/psviderski/uncloud/releases/tag/v0.22.0) (6 November), adding cluster storage for Caddy certificates by default, service and container labels, in-place CPU and memory limit updates, image removal across machines, machine DNS names and a faster stop-first deployment.

## Milestones

Numbers are identifiers, not order; the order is in [Sequencing](#sequencing).

### M1 — TypeScript adoption (done)

Typed `src/protocol.ts` control↔agent contract and injectable agent runners. Source and tests run as `.ts` through Node type stripping; only the Docker image is compiled to `dist/`. See [Development](development.md) and [Architecture](architecture.md).

### M2 — Cross-node networking, service names, ingress/TLS (done)

Health-aware cross-node service names (hosts-file `extra_hosts` entries, not DNS) are on by default with a `TUG_SERVICE_NAMES=false` opt-out, and the managed Caddy ingress provides optional `x-tug.ingress` routes, automatic TLS and HTTP round-robin balancing across serving endpoints. Cross-node names themselves do not balance traffic. Names and upstreams resolve to each node's `address` on the operator's private network; service names need published host ports. tug owns no overlay or workload-traffic encryption. See [Networking](networking.md). Stable rolling-service name/port and avoiding client recreation on endpoint changes remain in [Later](#later--only-if-needed).

### M3 — Rolling deploys of ingress-fronted services + automatic rollback (done)

Rolling rollouts for ingress-fronted services (start the new revision on its own host port, health-check it, switch the Caddy upstream, drain the old one), `x-tug.rollout` options and opt-in `x-tug.rollback: auto`. See [Architecture](architecture.md#rolling-rollouts-and-automatic-rollback) and [Compose extensions](compose.md#rolling-rollouts). The numbers it is held to are in [Testing](testing.md#metrics). Rolling services have no stable cross-node name and port; see [Later](#later--only-if-needed).

### M4 — Images without a registry, bare-host install (done)

Control stores built images as saved image files and agents download them over their own authenticated connection, so no registry or daemon change is needed. `deploy --build-local` uploads an image built on the operator's machine. `--install-docker` bootstraps Docker on apt and dnf hosts and in `node enroll` cloud-init. See [Architecture](architecture.md#image-artifacts). Each deploy transfers the whole image; layer reuse is in [Later](#later--only-if-needed).

### M5 — Streaming channel between agent and control (mostly done)

Agent-initiated WebSocket with long-poll fallback that wakes agents when work is queued and carries live sessions: non-TTY `tug exec` with stdin (credit-based flow control end to end since 2.0, so large dumps and archives pass through), `logs -f`, `ps` and `inspect` ([Architecture](architecture.md#agent-wake-channel), [Observability](observability.md#live-commands)). Remaining, at low priority: dropping the long-poll fallback (the WebSocket plus the periodic poll cover a lost socket), agent and daemon log streams, and terminating the remote process when an exec session is cancelled. PTY allocation and resize for `exec -t` shipped with [M14](#m14--engine-api-agent) through the Engine API.

### M6 — Placement and scheduling (done)

Node labels, `placement.labels`, `replicas: N` spread across matching nodes, `global: true` and `tug scale`. Scheduling stays central and simple: spread by count, skip stale nodes, no bin-packing. See [Compose extensions](compose.md).

### M7 — Shared volumes (removed)

An `x-tug.type: nfs` volume type was built and verified on real hosts, then removed: it mounted a share but could not run the NFS server, so users still prepared the host, and installing and exporting from tug would make it a host configuration tool. Shared storage is the operator's: S3-compatible object storage, or a file server mounted with plain Compose `driver: local` and `driver_opts` ([Volumes](compose.md#volumes)).

### M8 — Central API advantages (partly done)

Shipped: scoped operator credentials (`read`, `deploy`, `admin`, per project), a GitHub Actions deploy example and credential names in the audit trail ([Access control](access-control.md)). Shipped: best-effort signed outbound webhooks for actionable state transitions, with bounded retries and delivery metrics (shared with M9 alerting). The read-only web dashboard is dropped to [Later](#later--only-if-needed): `tug status`, `/metrics` and webhooks cover the need.

### M9 — Observability

Make behavior visible without adding required services: event hygiene (done), actionable notifications, structured logs, a small Prometheus `/metrics` endpoint on control, a readiness endpoint, sample alert rules and optional user-facing probes. Start with bounded signals for node report age, deployment outcomes, backup outcomes and control readiness; add resource statistics only when a recovery or diagnosis exercise demonstrates a need. Logs should identify the operation and affected resource while excluding credentials and secret values. The broader metric catalog in [Observability](observability.md) is a candidate inventory, not a commitment to ship every metric in the first slice. Point operators who want deeper resource detail at cAdvisor or node_exporter deployed as ordinary services.

### M10 — Private-by-default port exposure (done)

A published port such as `3306:3306` listened on every interface of the node, and Docker's iptables rules bypass host firewalls such as ufw, so a database published for cross-node service names was reachable from the internet. Now published ports without a host IP are bound to `127.0.0.1` when only the local ingress dials them, and otherwise to the node's `address` with a `ports.public` warning event when it is public; an explicit host IP (including `0.0.0.0`) is left as written, and `tug doctor --nodes` reports containers listening on a public address. See [Networking](networking.md#published-ports-private-by-default). This was a prerequisite for recommending the scaled topology on an operator-provided private network.

### M11 — Backups, restores and run-once jobs

Working plan: `plan-backups.md`.

The stateful half of principle 5, and something a central control plane does better than distributed schedulers: one schedule, one catalog, retention and restore.

- **Done: generic backups.** `x-tug.backup` marks a service or a volume. tug has no database support of its own: a service backup is a `command` run in the running container whose output is stored (database recipes are documentation), a volume backup archives its files. Control schedules them as agent commands on the placement node; the agent streams into restic in a helper container, uploading to a destination configured on control (S3-compatible, encrypted before leaving the node), one repository per project. Retention, a catalog, `backup run` and `backup list`, and `backup.*` events for completed, failed, missed and stale runs. See [Backups](backups.md).
- **Done: restore.** `tug restore` locks the project, stops the services that write to the target, takes a safety backup, restores through the service's own `restore` command or the volume's files, and starts them again; an interrupted restore keeps the writers stopped until resumed or released. A scratch restore of a volume touches nothing live.
- **Done: `tug run`.** `tug run SERVICE -- cmd` runs a one-off container with the service's image, environment, secrets, network and mounts, returns the exit code and is audited.
- Not done: `x-tug.release` (a command that runs once per deployment before or after rollout, recorded on the deployment, a failure stopping the rollout), a scheduled restore drill (the weekly `restic check` and prune are done), and failed or missed backups as webhooks (M8).
- Moving a stateful service to another node (`tug move SERVICE --to NODE`) as backup, stop, restore and re-place, since the pieces are the same.

### M12 — Container networking over the mesh (cancelled)

Cancelled when tug stopped providing a workload overlay. tug will not build the proposed per-node container subnets, managed resolver or routable container network. The two operator-facing limitations this milestone was meant to solve—stable cross-node name and port for rolling services, and client recreation when `extra_hosts` endpoints change—are tracked independently in [Later](#later--only-if-needed) and do not assume a tug-owned overlay.

### M13 — Pinned images and one delivery path (done)

Pin image identity for reliable image rollback, and leave one way for tug-built images to reach a node. Mutable data and external side effects are not rolled back.

- **Digest pinning.** Control resolves each distinct published image tag once per deployment and stores `image@sha256:…` in desired state and canonical Compose before publication. Explicit pins need no lookup. Multi-platform indexes stay intact. Resolution failure leaves current desired state unchanged; rollback and scaling reuse stored pins. Nodes pull by digest from upstream. Private HTTPS registries use the encrypted project secret `TUG_REGISTRY_AUTH` and Engine API authentication, released only to assigned services. See [Control plane](control-plane.md#published-images-and-private-registries).
- **One built-image delivery path.** Remote and local builds always travel as retained saved archives from control. Built-image registry configuration, `--no-build-upload`, registry pull tokens and their rotate/revoke commands, registry auth hooks and node `docker login` are removed. Each node has one agent credential. CI-built images can be pushed independently and deployed through `image:`.

Each deploy still transfers whole tug-built images; a control-hosted image store, mirroring of published images and layer reuse are in [Later](#later--only-if-needed) until image size hurts.

### M14 — Engine API agent

The agent stops running the `docker compose` CLI and reconciles containers through the Docker Engine API. The agent already works around Compose: rolling revisions are separate Compose projects with hand-made networks and volumes carrying copied Compose labels, `depends_on` is stripped across them, and secret changes need forced recreates.

- The CLI normalizes the Compose file (interpolation from control's values, `extends` and profiles; secret variables are left as sentinels for the agent to substitute) and sends the canonical definition; this was `docker compose config` and is now tug's own reader, with `--compose-cli` as the fallback; control validates an explicit allowlist of supported keys, including resource limits; agents never parse Compose YAML. Nodes need only the Docker Engine, not the Compose plugin.
- One reconciler for every service: containers carry `tug.*` labels with a hash of their resolved configuration, including the image reference and the versions of the secrets they use, and are recreated when it changes. `recreate` and `rolling` become two strategies of the same loop. tug names its own networks, volumes and containers; service names are network aliases.
- Secrets are substituted into the container environment by the agent; no `.env` file on disk. Health checks stay agent-run, because images often lack the tools a Docker `HEALTHCHECK` would need.
- `exec -t` with a real PTY and resize, and `logs`, `ps` and `inspect` from the API instead of CLI output.

### M15 — Flexible node roles

- **Control on a runtime node.** Installing control and a node on the same host is supported, so a small setup needs no dedicated control VPS. Control's API is then served through the node's managed Caddy, since both need ports 80 and 443. Keep a direct control port bound to loopback or a private node address as break-glass access, so a broken ingress or agent never locks out the fix path.
- **Builder nodes.** Builds run on a node labelled `builder`: control queues a build command, the agent downloads the source context from control, builds it and uploads the saved image to control the way `deploy --build-local` does. Without a builder node, control builds, as today. This keeps untrusted Dockerfile builds and their CPU and memory use off the host that holds the secrets database.

### M16 — Capabilities and delegated authority

Proposed, after 1.0, and additive, so every step is a minor. The `root` credential `tug control setup` imports is an admin, and the only narrower choices are two coarser roles plus a project list. Automation, CI, teammates and AI agents driving the CLI each need exactly their job's authority, and nothing today lets a client be safely handed less than `deploy` (which includes `exec` and so the workload's secrets). The design is in [Capabilities](capabilities.md): operations and resources instead of route roles, grants with typed caveats, sessions that intersect with their parent and cascade on revoke, plans with risk tags, approvals bound to a plan hash, and explained denials. Steps: operation table with a golden compatibility test, grants with `whoami` and per-secret grants, sessions and attribution, plan and risks, approvals, then consumers. The engine reduces the blast radius of confused or injected automation and leaked narrow credentials; it is not tenant isolation ([product decisions](#product-decisions-and-reasoning)). Judge it by whether a consumer can be handed less than root and whether its denials are understandable.

### M17 — Post-quantum signatures (done in 5.0)

- New installations create an ML-DSA-87 CA and every certificate follows its CA's algorithm; installations from before 5.0 keep ECDSA P-256 until they rotate ([Cryptography](cryptography.md#signatures)).
- `tug control ca rotate` and `finish` replace the CA with both CAs trusted in between: control serves each client the chain of the CA it pins, nodes rekey on their own, and operators run `tug credential rotate`.
- The control and agent image runs Node 26, where WebCrypto ML-DSA is not experimental; the CLI needs Node 24.19.

## Later / only if needed

- **Consoles and agent-built control planes**: a console that is a client of the controller (never embedded in it), hosting dashboards that users prompt an agent to build, plus a generated OpenAPI description, a change feed, `tug mcp` for desktop and IDE frontends and a remote MCP endpoint with OAuth for hosted ones. Depends on M16; the options and the demo design are in [Consoles](consoles.md).
- Warm-standby control plane (WAL shipping or periodic backup plus promote), see [Positioning](#positioning).
- A stable cross-node name and port for rolling services, so clients need not switch to an ingress hostname or discover the serving revision's port. Revisit only with a concrete multi-node need; a solution must work over the operator's network and must not assume a tug-owned overlay.
- Avoid recreating client containers when cross-node `extra_hosts` endpoints change, while preserving health-aware names and zero-downtime rollouts. This is an endpoint-update problem, not a reason to recreate a tug-owned overlay.
- A host-level agent helper or standalone agent binary, for work a container should not do, such as host mounts outside Docker. Shares the build with the standalone CLI binary ([Standalone binary](standalone-binary.md)).
- A control-hosted OCI image store, mirroring of published images and an agent-local registry endpoint for layer reuse, once whole-image transfers or upstream rate limits hurt. Mirroring is opt-in; it makes control a bandwidth and disk bottleneck and a dependency for every pull.
- Standalone Bun-compiled `tug` binaries and a Homebrew tap, so operators need no Node.js.
- A minimal read-only web dashboard over `/api/v1/status` and `/api/v1/events`.
- **Load-balanced internal service endpoints:** demand-driven and unstarted. Managed HTTP ingress already uses round robin; the gap is service-to-service traffic through cross-node names. Evaluate endpoint updates without client recreation first. A resolver can refresh discovery records but does not by itself guarantee request distribution, move existing connections or supply a stable port for rolling services. Before adding a managed proxy, define the workload and protocol, connection draining, behavior while control is down and the operational cost on a small VPS. The resolver proposal in `plan-service-dns.md` explicitly excludes load balancing.
- Multiple routes per service, and wildcard certificates issued by Caddy through DNS-01 (wildcard hosts are issued per name on demand, and `tug domain` maps extra hostnames onto a route; see [Ingress](ingress.md#mapped-domains-and-wildcard-zones)).
- **Managed ingress edge features** (retries, WebSocket survival across reloads, opt-in access logs, per-host metrics on the loopback admin endpoint and a 503 or `maintenance: true` response are done): collecting the metrics through control, and opt-in per-route options (timeouts, body limit, compression, redirects, basic auth, IP allowlist) on typed `x-tug.ingress` keys rather than a raw Caddyfile. Compared with kamal-proxy, Uncloud, Traefik and Dokku in [Edge features](ingress.md#edge-features); the phased checklist is `plan-ingress-edge-features.md`.
- Managed DNS convenience domain for ingress, similar to uncloud's `*.uncloud.run`.
- **File-mounted workload secrets**: Compose `secrets` delivered as read-only files under `/run/secrets/` from an agent-managed host tmpfs, instead of container environment variables, with `tug secret set --file`, reference-aware deletion and non-reusable secret generations. Starts with a storage and reboot spike ([File-mounted workload secrets](workload-secrets.md)); an external provider such as Infisical or Vault is a separate, unstarted question.
- **Post-quantum follow-ups**: an SLH-DSA root over ML-DSA-87 leaves, so a structured-lattice break exposes only reissuable leaves (needs a signing path outside WebCrypto, which has no SLH-DSA); refusing classical key exchange on the control port, which changes who can connect and needs a major; a shorter CA lifetime now that `tug control ca rotate` exists. See [Post-quantum signatures](post-quantum-signatures.md).
- **Podman and other container engines**: rootful Podman through its Docker-compatible API socket, with the engine detected and reported, the remaining `docker` CLI shell-outs moved onto the Engine API, and a Podman integration tier. containerd is out of scope because it has no Engine API. Starts with a spike on a real Podman host; the findings, decisions and checklist are in [Container engines](container-engines.md).
- Proposals evaluated and not started, kept as local working files until one is accepted: a Swarm-backed tug (`plan-swarm-backend.md`), an SSH hub-and-spoke controller instead of outbound agents (`plan-ssh-architecture.md`), staging as a project per environment rather than new deploy machinery (`plan-staging.md`), and removing container recreation on topology changes with cross-project service names (`plan-service-dns.md`, `plan-project-exports.md`). Each needs a demonstrated need and a comparison against the contracts frozen at 1.0 before it moves out of this list.

## Product decisions and reasoning

tug serves a trusted operator or small trusted team running Compose applications on one or a few ordinary VPSes. The primary topology is an application and its state on one node, including several independent applications on one node; additional nodes first add capacity and placement for independent applications. A scaled single application is a later, demand-driven use case. Judge work by whether it makes installing, operating and recovering those applications easier and safer, not by feature parity or the number of orchestration milestones completed.

The control plane earns its cost through understandable state, reliable deployments, backup visibility and recovery. Prefer a proven, repeatable recovery journey over additional scheduling, networking or infrastructure features. Restic is the backup repository mechanism; tug's responsibility is to make backup status, credentials, off-host copies and actual restore outcomes understandable. Historical QEMU recovery exercises have recovered a lost workload node and control plane; they do not cover every failure mode. Do not set recovery time or data-loss targets until repeated representative exercises measure them.

Deployment authors are trusted infrastructure operators. Project-scoped credentials are operational least-privilege controls that reduce accidental access and limit a compromised credential's API authority; they do not isolate mutually untrusted code, shared kernels, application networks, builds or workload secrets. An operator who can deploy or execute code must be trusted with the workload's secrets and the nodes they can select. Use separate hosts or control planes for mutually untrusted authors. Continue fixing concrete authorization, confidentiality and data-safety defects, but do not add a complex tenant-isolation policy without an explicit user need and a coherent end-to-end threat model. An earlier project node/hostname grants and host-feature restrictions experiment remains separate from the recovery-first branch; evaluate it against this contract before adopting it. It is not a product decision to support hostile tenants.

Every subsystem tug owns carries maintenance and failure costs. Keep the outbound agent while its NAT and unattended reconciliation benefits justify it, but a bounded SSH-controller experiment is legitimate if it preserves the operational guarantees users need. Compare control-hosted image archives with an existing registry on deployment, recovery, storage, security and operational cost before expanding either path. Keep the Compose subset explicit and predictable, use the operator's private network for cross-node workloads, and prefer simple placement over a general scheduler. Remove or narrow an existing feature if its cost exceeds its demonstrated value.

Claims must match verified behavior. Image rollback does not undo data, schema or external side effects; private port binding depends on the configured address and network; scoped credentials are not tenant isolation. Workload health on a node and user impact through DNS, TLS, ingress and dependencies are separate observations. Each claim needs tests at the cheapest useful layer and real-host evidence for the end-to-end operating journey.

## Sequencing

1. **Done:** review the security work against the trusted-operator contract. The independently useful data-safety and confidentiality fixes are in; the Docker-socket finding (SEC-01) is accepted by design and recorded as such in [Security](security-audit.md); grants stay out, and no tenant-isolation boundary is claimed.
2. **Done on 0.9.0, to repeat on the release candidate:** prove recovery on disposable hosts using published artifacts: install WordPress, back up database, uploads, control state, credentials and image artifacts; recover a lost workload host and then a lost control plane onto fresh storage and verify the site ([Real-host evaluation](real-host-evaluation.md#recovery-drill-with-the-published-090-release-2-november-2026)). The control and workload backups are separate and both must be recoverable.
3. **Done:** 1.0.0 tagged once the [gate below](#road-to-100) passed; 1.x minors since.
4. **Now, ordered by operator value** (working file `plan-operator-value.md`; a hands-on VM run and an outside product review on 9 November 2026 independently reached the same order):
   1. **Move bulk data in and out.** End-to-end backpressure for `exec`/`run` stdin and stdout (every live-channel hop still caps at 1 MiB, and a slow reader cuts a download far sooner), tested at 100 MB in both directions with a hash check; a documented way to move a database or a directory, and a "move an existing site in" guide.
   2. **Hear first, and say what is true.** Actionable notifications for failed, missed or stale backups, crash loops, failed or rolled-back deployments and stale nodes; an optional external HTTP probe per ingress host distinguishes service health from user reachability. Keep notifications actionable and include the affected resource, observed failure, and next operator check.
   3. **Backups you can trust.** Done: `backup list --check` fails when nothing is protected, a protection level per target (off-host, verified, restore-tested; a local destination has none), the weekly `restic check` and prune with `tug backup verify`, the destination check (`tug backup destination check`), and cleanup of scratch volumes and safety snapshots. Not done: fault exercises for destination outage, damaged repository, crash during control activation and agents reconnecting after an older snapshot. The historical QEMU recovery drill covers lost workload and control hosts; it is evidence for those paths, not these additional failure scenarios.
   4. **Staging that is more than a pattern.** `tug project delete` and a cross-project data copy.
   5. **Show the operator's scope.** Label control-wide views, show the resolved control and project before high-impact commands, give `ps`, `events` and `doctor` a compact human default.
   6. **Done: control is the only source of deployment values.** Operators could not tell whether `${NAME}` came from control, their shell or `.env`. Now every value comes from the project store (secrets through `tug secret`, visible values such as image tags, hosts and ports through `tug var`, one name space), an explicit `deploy --var`, or the default in the file; the shell, `.env`, `env_file` and `COMPOSE_PROFILES` are ignored, `deploy --dry-run` and the deployment record show each value's source, and `secret import` / `var import` move an existing `.env` in ([Where values come from](compose.md#where-values-come-from), [upgrade note](releases.md#upgrading-to-30-values-come-only-from-control)). A `major`.
   7. **Then:** `x-tug.release` hooks, additional telemetry only when operating evidence demands it (the minimal structured logs, `/api/v1/metrics`, notifications and external probe are implemented), SEC-09 and SEC-06 as minors, and the `dnf` and two-node verification debt. Keep logs useful for diagnosing one failed operation and avoid per-deployment or per-request identifiers as metric labels.
5. Reconsider flexible node roles, scaled WordPress, additional networking, dashboards and stronger isolation only for a demonstrated need. Co-locating control is attractive for small installations but requires an independently tested off-host recovery path and an explicit host trust model.

## Road to 1.0.0

A 1.0 tag promises that [these contracts](releases.md#what-10-freezes) change only compatibly inside a major, so the gate is about being able to keep that promise, not about features:

- [x] Control and agent databases carry a schema version and ordered migrations, copy a database aside before the first migration and refuse one from a newer tug ([Architecture](architecture.md#sqlite-storage)); the committed `v0.2.0` and `v0.14.0` schemas upgrade in `src/db/migrate.test.ts`.
- [x] Version skew follows semver: only a newer major (or `0.minor` before 1.0) is refused, and `releases.md` ties the bump to wire compatibility.
- [x] The public contracts are listed in [Releases](releases.md#what-10-freezes) and the `x-tug` schema is published and linted against the validator.
- [x] SEC-01 is recorded as accepted by design instead of left open; no other original finding is open.
- [x] A real-host run of the release candidate [follows the README quick start as written, upgrades from 0.14 and exercises the control rollback lane](real-host-evaluation.md#100-release-candidate-on-qemu-vms-7-november-2026): done on QEMU VMs for the quick start, the upgrade, migration and agent upgrade, the rollback lane including the `.pre-v<N>.bak` copy, and the [recovery drill](real-host-evaluation.md#recovery-drill) (workload node lost, then control lost, with S3-compatible workload backups and named volumes), and after the release the [published 1.0.0 npm package and image](real-host-evaluation.md#published-100-smoke-test) on a fresh VM and over an existing control.
- [x] The two partly fixed findings do not gate 1.0. SEC-06: `tug control setup` imports the root credential into the user's config directory (`0600`) and writes a file next to the sources only for an explicit `--credential-out`, so the remaining risk is an unrecognized secret in a build context, which Docker shares and which is documented as the author's responsibility. SEC-09: only trusted deployers can occupy the global writer, a build is killed after 30 minutes and output is bounded, so the worst case is a delayed rollback, now documented in [Troubleshooting](troubleshooting.md#deploy-fails-or-a-service-is-unhealthy). Moving preparation out of the writer and capping upload totals change no frozen contract and ship as minors.

Not gates: webhooks, metrics, `x-tug.release`, `tug move`, builder nodes, the Swarm and SSH proposals. They are additive and ship as minors.

M10 is done; M12 is cancelled and its residual limitations are deferred. M14 and much of M11 are implemented; the current priority is verifying the complete operating journey rather than repeating those milestones. The milestone descriptions and checklist record existing work and candidates, not commitments that override this sequence.

Guided onboarding (`tug setup`, an inferred node name, and `node add` offering Docker, the inter-node address and ingress in a terminal) answers the first-run friction recorded in [real-host runs](real-host-evaluation.md). It prompts only in a terminal outside CI; scripts pass the same choices as flags. The prompts have unit and CLI tests but have not yet been exercised on real hosts, so the next real-host run should follow the README quick start as written.

Historical validation: [real-host runs](real-host-evaluation.md) on two Ubuntu 24.04 hosts covered SSH install with the Docker bootstrap, the now-removed WireGuard mesh, an agent behind bridge NAT, a publicly trusted Let's Encrypt certificate from the managed Caddy, cross-node service names as then implemented, remote and `--build-local` deploys, rollback from a retained image, a rolling rollout through the public ingress with no failed requests (over 2,200 sampled), a failing version rejected while the old revision kept serving, automatic rollback, and on freshly wiped hosts label placement, `global`, `tug scale`, `ps`/`inspect`/`exec`/`logs -f` and a cloud-init enrolled node behind a deny-all-inbound firewall ([M6, M7 and enrollment](real-host-evaluation.md#m6-m7-and-enrollment-on-fresh-hosts)). The mesh and mesh-based name results are retained as history, not evidence for the current plain-address network path. Not yet validated on real hosts: the current plain-address cross-node service-name, ingress and private-port path, a node behind real NAT, certificate renewal, arm64 nodes and dnf-based hosts.

The test layers, the metrics milestones are held to and the backlog of mocked tests are in [Testing](testing.md).

## Checklist

- [x] M1 TypeScript adoption merged
- [x] M2 networking, service names, ingress/TLS: default-on cross-node service names over node `address` values, `x-tug.ingress`, managed Caddy with `auto`/`custom`/`off` TLS ([Networking](networking.md))
- [x] M3 rolling deploys with ingress upstream switching, `x-tug.rollout` (`strategy`, `drain`; `maxSurge` not implemented), opt-in automatic rollback, run on real hosts through the public ingress
- [x] M4 images stored on control, retention tied to rollback history, agent image pruning, `deploy --build-local`; M13 makes this the only built-image delivery path
- [x] M4 opt-in Docker install for `node add`/`control setup` (verified on Ubuntu 24.04) and `node enroll --install-docker` cloud-init (verified on a cloud-init host)
- [ ] M4 dnf bootstrap verified on real Fedora and Rocky/AlmaLinux hosts
- [x] M5 wake channel, faster convergence, non-TTY `exec` with stdin, `logs -f`, `ps`, `inspect`
- [ ] M5 agent/daemon log streams
- [ ] M5 long-poll wake fallback removed; WebSocket plus periodic poll
- [ ] M5 remote process termination when an exec session is cancelled or disconnected
- [x] M6 node labels, label placement, replicas spread, `global` mode, `scale` command, verified on real hosts
- [x] M7 `nfs` volume type, removed: shared storage is the operator's (S3-compatible storage or `driver_opts`)
- [x] `tug tui` terminal UI phases 1 to 3: overview and attention list, live logs, inspect and shell, confirmed restart, rollback, cancel and backup, and `GET /api/v1/whoami` ([Terminal UI](tui.md))
- [ ] `tug tui` phase 4 (admin actions typed-name confirmation, screen lock, preferences, credential contexts) and phase 5 (metrics columns with M9)
- [x] M8 scoped operator credentials, CI deploy example, credential names in the audit trail ([Access control](access-control.md))
- [x] M8 best-effort signed outbound webhooks with bounded retries and delivery metrics
- [x] M9 event hygiene ([Architecture](architecture.md#events)) and observability design ([Observability](observability.md))
- [x] Streaming: Docker daemon events in the agent (crashes, OOM kills, crash loops), agent events over the stream socket, the operator watch channel (`GET /api/v1/watch`, `events?after=`) and node presence (`connected`) ([Architecture](architecture.md#operator-watch-channel))
- [x] M9 structured logs (`TUG_LOG_FORMAT`, `TUG_LOG_LEVEL`), request IDs and bounded context
- [x] M9 `GET /api/v1/metrics` on control (Prometheus text, `read` credential): project-filtered deployment and backup state, node report age, bounded writer queue and webhook delivery
- [ ] M9 continuous agent-reported resource statistics, only when demonstrated necessary
- [x] M9 authenticated `/api/v1/readyz`: database read, overdue writer and restart-required checks ([Observability](observability.md#health-endpoints))
- [x] M9 metrics authorization, missing-data, escaping and documentation checks; external reachability probe tool
- [ ] M9 application-specific alert thresholds selected from measured operating objectives
- [x] M10 published ports bound to the node address or loopback by default; `doctor` reports public listeners
- [x] M11 spec written
- [x] M11 `x-tug.backup` (generic: a command in a service, or a volume's files), scheduled backups to S3-compatible storage with restic, catalog, `backup run`, `backup list`, `restore` (verified against real Docker and on two real hosts with an S3-compatible server and a scheduled run: [Real-host evaluation](real-host-evaluation.md#generic-backups-restore-and-tug-run-on-fresh-hosts-1-november-2026); not yet against AWS S3)
- [x] M11 `tug run` one-off containers
- [ ] M11 `x-tug.release` run-once hooks
- [x] M11 weekly maintenance (`restic check`, prune): once a week per repository, with `tug backup verify` and protection levels ([Verify a repository](backups.md#verify-a-repository))
- [ ] M11 restore drill
- [x] M11 `backup destination check` (and `destination set` checks by default); SFTP and rclone destinations are rejected for now because the helper has no SSH keys or rclone configuration
- [x] M11 `restore` waits for the restored writers to be serving again (five minutes, then it finishes with a warning)
- [x] M11 list and remove scratch-restore volumes, and expire safety snapshots: `tug restore list`, `restore remove` and `--expire-safety` ([Clean up after restores](backups.md#clean-up-after-restores))
- [x] M11 `backup list --check`: exit nonzero when any target is stale, failed or missed, as an interim for cron and monitors until webhooks (M8) exist
- [x] M11 `backup list --check` also fails when nothing is protected: no destination, or no enabled targets unless `--allow-empty` (2.0.0)
- [x] M11 `backup list` shows each target's protection level: off-host, verified (the repository's last check passed within eight days), restore-tested (a scratch restore within 90 days); a local destination has none ([Protection levels](backups.md#protection-levels))
- [ ] Control recovery drill on disposable hosts for the PR #123 paths (`control backup --download`, `control restore --from-file`, the activation journal): a damaged repository, a crash during activation, and agents reconnecting after an older snapshot is restored
- [x] Bulk `exec`/`run` input and output with end-to-end backpressure, verified at 100 MB in both directions with a slow reader and a hash check (2.0.0; in-process end-to-end test, not yet on real hosts)
- [x] Control is the only source of deployment values: `tug var`, `secret import`/`var import`, `secret set --from-file`, `deploy --var`/`--profile`/`--dry-run`, a per-deployment value record with sources, secrets limited to `environment`, `command`, `entrypoint` and `healthcheck.test`, and the shell, `.env`, `env_file` and `COMPOSE_PROFILES` ignored (3.0.0)
- [ ] Operator scope cues: control-wide views labelled, the resolved control and project shown before high-impact commands, compact human output for `ps`, `events` and `doctor`
- [x] M11 `memory` under `x-tug.backup` for the restic helper's memory limit
- [x] A failed health check says when the agent runs outside a container (`doctor` does not check it separately)
- [x] `TUG_ROLE=agent` works in the runtime image: it no longer sets a default command
- [ ] A `tug run` option to start without the service's volumes (`--no-volumes`), and a decision on whether it should take the project lock
- [ ] M11 `tug move` for stateful services
- [x] M12 cancelled with the tug-owned overlay; stable rolling-service name/port and endpoint-change recreation moved to [Later](#later--only-if-needed)
- [x] M13 stopgap: published images pulled only when a deployment revision is new to the node
- [x] M13 digest pinning for every `image:` at deploy time, used by rollback
- [x] M13 bring-your-own registry, registry pull tokens and `docker login` removed; one node credential
- [x] M14 Compose normalized on the operator machine; allowlist validation on control
- [x] M14 Engine API reconciler with config-hash recreation, `recreate` and `rolling` strategies, no `.env` on disk
- [x] M14 `exec -t` with PTY and resize; `logs`, `ps`, `inspect` and ingress on the Engine API
- [x] M14 Compose plugin no longer required on nodes (the runtime image no longer ships it); the control-plane host runs control with `docker run` and `tug deploy` has its own Compose reader, so Compose is needed nowhere by default
- [x] One mutual-TLS port for operators, CI and nodes, certificates from control's private CA, immutable node IDs, and `tug doctor` certificate expiry and clock skew ([Control plane](control-plane.md#authentication-and-pki), [Nodes](nodes.md))
- [ ] M15 control on a runtime node behind the managed Caddy, with a break-glass control port
- [ ] M15 builds on `builder`-labelled nodes, uploaded to control as saved images
- [ ] M16 operation table (`ROUTES`) with a golden test that the three roles decide every route as before, live operations split
- [ ] M16 grants, `decide`, `credential create --grant`, `whoami`, `authz/check`, explained denials, root-equivalence warnings, per-secret grants
- [ ] M16 sessions with lineage, intersection and cascade revoke, `on_behalf_of` attribution, `tug session`, `tug login`, `tug sudo`
- [ ] M16 deployment plan route, risk tags, `denyRisks` and `images` caveats
- [ ] M16 proposals and approvals bound to a plan hash
- [ ] Consoles: generated OpenAPI from the operation table, change feed and events cursor, idempotency keys ([Consoles](consoles.md#controller-changes))
- [ ] Consoles: `tug mcp` over stdio with a curated tool set, annotations from effect classes and a tool list that follows the session's grants ([Generic AI frontends](consoles.md#generic-ai-frontends-and-mcp))
- [ ] Consoles: remote MCP endpoint with OAuth, one session per client connection, for hosted chat frontends
- [ ] Consoles: demo console deployed as a tug project, hosting dashboards published with `publish_dashboard` ([Demo console](consoles.md#demo-console))
- [ ] Scaled WordPress reference example (code in image, shared uploads) validated on real hosts
- [ ] Mocked tests from the [Testing](testing.md#backlog-of-mocked-tests-proposed) backlog: revisions started per deployment and old-schema database behavior
- [x] M13 uncloud release baseline rechecked and updated in [Positioning](#positioning); repeat at the start of each milestone
- [x] Guided onboarding: grouped `tug <subject> <verb>` commands, `tug setup`, name inference and `node add` prompts that never run without a terminal
- [ ] Follow the README quick start, prompts included, on fresh hosts and record the result in [real-host evaluation](real-host-evaluation.md)
- [x] `tug lint` and the published `x-tug.schema.json`, kept in step with the validator by a test
- [x] Version skew checked on ordinary traffic (`x-tug-version`, `x-tug-client-version`), following semver, with a CA/credential mismatch diagnosis in `tug doctor`
- [x] Schema versioning and migrations for control and agent databases
- [x] Interactive selection of services and nodes, and progress reporting for long-running commands
- [x] 1.0.0: the [gate above](#road-to-100) passes and the release is tagged
- [ ] Each milestone: tests added, README.md and docs updated, its own plan file folded into docs and deleted when done
