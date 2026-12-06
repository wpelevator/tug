# Development

The source is TypeScript. Development and tests run the `.ts` files directly through Node's built-in type stripping, so there is no build step, but it needs Node 24.19 or newer (`engines.node`): the first Node 24 that reports the negotiated TLS group, so the PKI tests assert hybrid post-quantum key exchange. The ML-DSA-87 certificates the tests issue need OpenSSL 3.5 (Node 24.5) and WebCrypto ML-DSA (Node 24.7), which 24.19 also has, with an experimental warning that Node 26 drops. The image runs Node 26 ([Cryptography](cryptography.md#key-exchange)). Development and CI use Node 24 (`.nvmrc`). SQLite uses built-in `node:sqlite`, a release candidate from Node 24.15 that loads without an experimental warning; installation requires no SQLite npm addon, Python or C++ compiler. Compilation to `dist/` happens when building the Docker image and when packing the npm package (`prepack`).

```bash
npm install
npm test
npm run typecheck
npm run lint
npm run format
npm run schema
npm run build
npm run test:smoke:dist
```

Code style is enforced by Prettier (`.prettierrc.json`: 100 columns, single quotes, trailing commas; indentation comes from `.editorconfig`). `npm run lint` runs ESLint and then `prettier --check .`, and CI runs it, so an unformatted file fails the build. `npm run format` rewrites files with Prettier and then applies ESLint's autofixes. `eslint-config-prettier` switches off the ESLint rules that would fight the formatter, so ESLint only reports correctness problems. The one style rule it adds is `max-depth` (5) with `no-else-return`: early `return` guards are the house style, but a loop or state machine whose body needs several `continue`/`break` exits, or nests deeper than that, should be split into a function per item or per state that returns early instead (see `serviceTarget` in `src/backup/config.ts` and the `advance*` handlers in `src/backup/restore.ts`). `no-continue` is deliberately off: a one-line `continue` guard at the top of a short loop is fine. Prettier covers TypeScript, JavaScript and JSON; Markdown, YAML, the install templates and generated files are listed in `.prettierignore`. Prettier moves a trailing `// eslint-disable-line` comment when it rewraps a statement, so put suppressions on their own line above the code they cover (`// eslint-disable-next-line`).

`npm test` runs `node --test 'src/**/*.test.ts'`. `npm run typecheck` runs `tsc --noEmit` over `src/` and `tests/` with `strict` on. `npm run build` compiles `src/` to `dist/` (JavaScript plus `.d.ts`) and copies `src/templates` to `dist/templates`. `npm run test:smoke:dist` builds and checks that `control setup` and `node add` render their templates from `dist/`.

`npm run schema` regenerates the committed, published `x-tug.schema.json` (the editor schema for `x-tug`, see [Compose extensions](compose.md#editor-autocomplete-and-squiggles)) from `src/compose/x-tug-schema.ts`. A test compares the committed file against a fresh generation, and further tests pin the schema's key lists and enums to the validator constants they mirror, so the schema cannot drift from `tug lint` and deploy; a schema change means changing the generator and running the script.

Import specifiers in the source use the `.ts` extension (`import { x } from './files.ts'`) because Node's type stripping does not remap `.js` to `.ts`; `tsc` rewrites them to `.js` in `dist/` (`rewriteRelativeImportExtensions`). Only erasable TypeScript syntax is allowed (`erasableSyntaxOnly`: no enums or constructor parameter properties).

Unit tests sit next to the module they test as `src/**/*.test.ts`, and the folder layout is described in [Architecture](architecture.md#source-layout). The agent integration test lives in `tests/integration/`. [Testing](testing.md) explains how the test layers fit together and what each one is expected to catch.

## Docker image

The runtime Dockerfile is multi-stage: a build stage runs `npm ci && npm run build`, and the final image ships `dist/` plus production dependencies only, with entrypoint `node dist/main.js`. `tsc` does not copy `src/templates/*`, so `npm run build` copies them next to the emitted `dist/cli.js`; the CLI resolves them relative to the running file, so `node src/cli.ts` and `node dist/cli.js` both work.

The runtime image ships the Docker client (control uses it to build, save, load and tag images, inspect manifests and prune the build cache through the mounted socket; image inspect, image removal and the version check use the Engine API) and the compiled `tug-runtime` entry (`dist/main.js`). It deliberately has no Compose plugin: agents drive the Docker Engine API, and the control-plane host runs the control container with plain `docker run`. It is based on `node:24-alpine` (musl), which keeps the image about half the size of a Debian one; the Docker client comes from Alpine's `docker-cli` package, so the Docker daemon, containerd and runc are not installed.

Run `npm run test:smoke:image` to build the actual shipped runtime image and execute its Docker client and Node binaries, the compiled control/agent database initialization (a writable snapshot and read-only validation) and `tools/scripts/verify-mtls-runtime.js`, which issues certificates with `@peculiar/x509`, serves mTLS with the production TLS options and calls it through the undici transport, including the loopback connect-target override that still verifies the generated control name. Nothing from the host socket or CLI plugins is mounted. To test an already-built image, set `TUG_RUNTIME_IMAGE=<tag>`; to check another Dockerfile, set `TUG_RUNTIME_DOCKERFILE=<path>`. CI runs this packaging smoke before the integration test, so the fake-VPS image cannot mask missing runtime tools.

## Continuous integration and releases

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests: typecheck and lint on Node 24 (the version in `.nvmrc`), unit tests and the dist smoke test on the exact minimum Node 24.19.0 and current Node 24 and 26, plus the Docker integration tests (fake VPS containers, registry-free image delivery, plain-address cross-node networking and rolling rollouts) as separate jobs. `.github/workflows/release.yml` versions and publishes; see [Releases](releases.md). Every user-facing change needs a changeset (`npm run changeset`).

### CI caching

The `.github/actions/setup` composite action installs Node.js with the npm download cache (keyed on the lockfile) and runs `npm ci`; every job uses it. The integration jobs prebuild their images with `.github/actions/build-images` (Buildx and the GitHub Actions layer cache, scopes `runtime` and `fake-vps`) and set `TUG_COMPOSE_BUILD=` so the integration scripts run `docker compose up` (on the CI host, to start the test stack) without `--build`; the Compose files tag those images `tug-runtime:integration` and `tug-fake-vps:integration`. Locally the variable is unset and the scripts keep passing `--build`. Only pushes to `main` write the cache, because a pull request can read the default branch's cache but not another pull request's. The release workflow's `edge` job exports the `runtime` scope and the versioned `image` job reads it. The Dockerfiles pin the Node.js major (`node:24-*`), so an upstream LTS bump cannot silently invalidate the cache or change the shipped runtime.

Published images are `ghcr.io/wpelevator/tug`. To test an unreleased CLI against a checkout, use `--build-local-image` on `control setup` and `node add` (builds `tug:local` from the working directory and copies it over SSH). The dev Compose files (`docker-compose*.yml`) and the integration tests always build the image from the checkout with `build: .` and never pull from GHCR.

## Compose stack

`docker-compose.yml` defines:

- `control`: the control plane on its single mTLS port `8443`, with SQLite, the master key, the private CA and saved image archives in a named volume, plus the Docker socket for builds. It requires `TUG_CONTROL_URL`, the HTTPS origin clients connect to.
- `agent`: an optional profile service (applying nothing, `TUG_APPLY=false`); run it with `--profile agent` once you have an enrollment credential for it.

```bash
export TUG_CONTROL_URL=https://localhost:8443
docker compose up --build control
# issue the root operator credential on the control-plane host (fresh state only):
docker compose exec control node dist/main.js control issue-credential --name root --role admin > tug-root.credential.json
node src/cli.ts init tug-root.credential.json
# prepare a node, then start the agent with the join key it prints:
node src/cli.ts node enroll --name dev-node --agent-control-url https://127.0.0.1:8443
TUG_JOIN_KEY=... docker compose --profile agent up agent
```

Control does not print or store a credential on startup; `issue-credential` writes the credential to stdout and keeps no private key. The agent keeps its identity in the `agent-state` volume, so it ignores the join key after the first start.

## Host mode

```bash
export TUG_CONTROL_URL=https://localhost:8443
npm run start:control
node src/main.ts control issue-credential --name root --role admin > tug-root.credential.json
node src/cli.ts init tug-root.credential.json
```

Host mode shares `./data` (or `TUG_DATA_DIR`) between control and `issue-credential`. Register a development node the way `node add` does, with the node making its own key:

```bash
export TUG_STATE_DIR=$PWD/data/agent TUG_NODE_NAME=dev-node
node src/main.ts agent identity > dev-node.csr
node src/cli.ts node register dev-node --csr dev-node.csr --address 127.0.0.1 | node src/main.ts agent install-cert
```

Start an agent that reports status without applying Docker changes:

```bash
export TUG_APPLY=false
npm run start:agent
```

Deploy a Compose project without uploading a build context:

```bash
node src/cli.ts deploy -f docker-compose.yml
node src/cli.ts status
```

Services with `build:` upload the current directory and control builds and stores compressed saved images for agents. `deploy --build-local` instead builds on the operator daemon and uploads archives; the platform must match target nodes. Published-image-only applications upload no context and control pins their registry digests before publication.

## Integration test

`tests/integration/compose/docker-compose.sample.yml` is a three-service sample app with explicit placement: `web` on `vps-a`, `worker` on `vps-b`, `cache` on `vps-c`.

`tests/integration/compose/docker-compose.integration.yml` starts a control plane and three fake VPSes. On macOS/Docker Desktop each fake VPS is a privileged Linux container with its own Docker daemon and tug agent, so agents apply containers into isolated Docker environments through their own Engine API rather than the host daemon.

```bash
npm run test:integration
```

The test starts control, runs a provisioner that issues the root credential and each fake VPS's node identity (the `agent identity` / `agent install-cert` flow, written to the shared `/tokens` volume), sets a sample secret, deploys `tests/integration/compose/docker-compose.sample.yml`, waits for all three agents to report the desired revision, verifies published images run by the digest pinned on control, and tears the stack down. Set `KEEP_INTEGRATION_STACK=true` to keep containers and volumes for inspection. The integration network defaults to subnet `10.89.240.0/24`; override it with `TUG_TEST_SUBNET` if that overlaps with local Docker or VPN networks. For concurrent runs, set a unique `COMPOSE_PROJECT_NAME`, `TUG_TEST_PORT` and matching `TUG_CONTROL_URL` (an `https://` connect target; the credential still verifies `https://control:8443`).

### Registry-free image integration

```bash
npm run test:integration:no-registry
```

The Node-driven `tools/scripts/integration-no-registry.js` uses `tests/integration/compose/docker-compose.integration-no-registry.yml` with isolated control and node Docker daemons and no registry service or registry configuration. It verifies remote builds with changed application contents under a reused display version, rollback, agent restart, local application builds and backup/restore with a fresh image download. Separate daemons ensure a node cannot accidentally reuse control's already-built image instead of downloading the archive. The API port defaults to `18081` (`TUG_IMAGE_TEST_PORT` overrides it); use a unique `COMPOSE_PROJECT_NAME` when running alongside other tests. `KEEP_INTEGRATION_STACK=true` preserves the stack for inspection. These container tests do not establish real SSH installation, public ACME certificate issuance or a real-host private-network/NAT baseline.

### Rolling rollout integration test

```bash
npm run test:integration:rollout
```

Layers `tests/integration/compose/docker-compose.integration-rollout.yml` over the same stack with a single fake VPS (`vps-a`) that runs the app and is the Caddy ingress node, then runs `tools/scripts/integration-rollout.js`. It deploys v1 of a rolling nginx service next to an unchanged recreated service, keeps requesting the app through Caddy from inside the VPS every ~50 ms while v2 rolls out (zero failed requests, v1 then v2 observed, the old container removed after the drain, the recreated service's container id unchanged), then deploys v3 whose health check fails and asserts that v2 kept serving the whole time, v3 never received a request, control recorded `deployment.auto_rollback` and the rollback deployment succeeded. It uses the compose project `tug-it-rollout` and the same host ports as the other integration tests, so run them one at a time; `KEEP_INTEGRATION_STACK=true` keeps the stack.

## Test VPS with Lima

`template-vps.yml` is a [Lima](https://lima-vm.io/) template for an Ubuntu VM with Docker and Node.js installed, useful as a real SSH target for `control setup` and `node add`:

```bash
limactl start --name=vps template-vps.yml
```

### Networking integration test

```bash
npm run test:integration:network
```

Layers `tests/integration/compose/docker-compose.integration-network.yml` over the same stack with plain numeric node `address` values and `vps-c` marked as an ingress node, deploys `tests/integration/compose/docker-compose.network-sample.yml` (`web` on `vps-a`, `client` on `vps-b`) and runs `tools/scripts/integration-verify-network.js`: a container on `vps-b` fetches `http://web:8080` by its cross-node service name, Caddy on `vps-c` serves `Host: app.test` from `vps-a`, and generated published-port bindings use the intended private node addresses rather than every interface. It uses the compose project `tug-it-net` and the same ports as the plain integration test, so run them one at a time.

## First boot with QEMU

`tools/scripts/qemu-first-boot.js` checks the cloud-init enrollment path on a real first boot, which the Docker fake VPS and the Lima template cannot. It needs macOS on Apple Silicon (it boots arm64 guests with HVF and the Homebrew edk2 firmware), `qemu-system-aarch64`, `qemu-img` and `xorriso` (`brew install qemu xorriso`), and an arm64 cloud image that ships cloud-init, such as `ubuntu-24.04-server-cloudimg-arm64.img` from `cloud-images.ubuntu.com` or `Fedora-Cloud-Base-Generic-44-1.7.aarch64.qcow2` from `download.fedoraproject.org`. Keep the publisher's checksum file next to the image (`SHA256SUMS`, a `*CHECKSUM` file, or `<image>.sha256` or `.sha512`) and the script verifies it. That checks integrity only, because the checksum file itself is not signature-checked.

```bash
node tools/scripts/qemu-first-boot.js --image ~/images/ubuntu-24.04-server-cloudimg-arm64.img --work ~/tug-qemu --keep
```

It starts a throwaway control on this machine whose certificate names `10.0.2.2` (how QEMU user networking reaches the host, so no bridge or root is needed), mints user-data with `tug node enroll --install-docker`, boots a copy-on-write disk with that user-data as a NoCloud seed and prints a timeline until the node reports to control. The work directory holds a root credential, an SSH key and a join key, so it is created private (`0700`); without `--work` it is `.qemu-work/` in the checkout, which Git ignores. The guest needs outbound internet to install Docker and pull the agent image from the registry; `--agent-image` points it at another tag. An operator part with an SSH key is merged beside tug's part, as a user's own user-data would be, so the script can inspect the guest. It logs in as the image's default user (`ubuntu`, `fedora` or `alpine`, chosen from the file name; `--ssh-user` overrides). On failure it stops as soon as cloud-init reports an error and prints the serial console and cloud-init output. `--keep` leaves the VM running, with `ssh -p 2222 -i <work>/id_ed25519 <user>@127.0.0.1`, until you press Ctrl-C, which also stops qemu and control. A clean Ubuntu run takes about a minute on a laptop.

`--block-docker-seconds N` makes `download.docker.com` unreachable until N seconds after early boot, to exercise the bootstrap's retries. The bootstrap reaches its first Docker download some 8 to 20 seconds into boot, because it first runs `apt-get update`. A short block (40) recovers after a few retries, and a block longer than the retry window plus that delay (for example 900) fails with `tug-bootstrap: failed during: adding the Docker apt repository`.

### A disposable VM for hand-driven drills

`tools/scripts/qemu-drill-vm.js` boots one Ubuntu arm64 VM that stays up, for drills that drive the CLI by hand (restore and upgrade drills, see [Real-host evaluation](real-host-evaluation.md)). `start` takes `--image`, `--work`, and optionally `--name`, `--ssh-port` (default 2222), `--forward <host>:<guest>,…` (for example `18443:8443` for control's mTLS port), `--memory` (4096), `--cpus` (2) and `--disk` (20G). It allows root login with a fresh key and writes `ssh` and `scp` shims into `<work>/bin`. With that directory first on `PATH`, `tug setup root@127.0.0.1 …` reaches the VM without touching `~/.ssh`, and the guest reaches this machine at `10.0.2.2`. `stop --work <dir>` kills the VM and leaves its disk.

```bash
node tools/scripts/qemu-drill-vm.js start --image ~/images/ubuntu-24.04-server-cloudimg-arm64.img --work ~/tug-vm1 --forward 18443:8443
PATH=~/tug-vm1/bin:$PATH node src/cli.ts setup root@127.0.0.1 --install-docker --build-local-image --control-url https://127.0.0.1:18443 -y
node tools/scripts/qemu-drill-vm.js stop --work ~/tug-vm1
```

Run `--build-local-image` from the checkout, because the build needs the Dockerfile in the current directory.

## Running the agent outside Docker

Run the agent in a container, as the installers do (`--network host`, the Docker socket mounted). An agent started as a plain host process, for example `node src/main.ts agent` on macOS, can create containers but cannot reach their IP addresses, so every TCP or HTTP health check times out and the deploy fails with a message such as `tcp timeout 172.21.0.2:3306` that does not mention where the agent runs. On Docker Desktop the Docker daemon lives in a VM, so container addresses are only reachable from inside it. When the agent is not in a container, a failed TCP or HTTP health check says so in its error and points at `docker run`; `doctor` does not check it separately.

## CLI conventions

The interface follows the conventions of `wp-release`: `tug <subject> <verb>` operations with the everyday project commands at the top level, kebab-case command and flag names, primary targets as positional arguments, named qualifiers with consistent meanings, and positive camelCase internal options (`--no-wait` becomes `wait: false`, never `noWait`). New structured CLI results use camelCase, and API responses printed unchanged may keep their database field names. Help, docs and tests change together when the interface changes.

CLI adapters resolve configuration, parse arguments and format results. Build, archive, installation and API primitives receive explicit values and injectable runners, and they do not discover CLI config or read unrelated environment variables. Keep domain logic in ordinary module functions, and add stateful classes only when a multi-step workflow needs shared state. Only operations that use Docker or SSH require those tools. Validation completes before side effects, and stdout meant as a runnable artifact or JSON stays directly usable.

The QEMU first-boot harness accepts `--verify-reliability` to require authenticated `/api/v1/readyz` and node-report metrics after enrollment. `TUG_LOG_FORMAT=json` exercises structured control logs during that run. Use a disposable work directory; the default cleans up the guest and source control process, and `--keep` deliberately leaves them running.
