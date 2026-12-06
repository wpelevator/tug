# Cryptography and post-quantum readiness

What tug encrypts and signs, with which algorithms, and which of them a future quantum computer threatens. `tug doctor` checks the part that depends on your machine:

```sh
tug doctor
```

```text
This machine
  ok    node          v24.19.0
  skip  docker        needed only for --build-local
  ok    key_exchange  X25519MLKEM768 with control (Node 24.19.0, OpenSSL 3.5.7)
```

`key_exchange` opens a connection to control and reports the key exchange group it negotiated. A classical group fails the check, and the error says whether this machine or control lacks ML-KEM.

## What is protected, and how

| Data | Algorithm | Quantum exposure | Where it is set |
| --- | --- | --- | --- |
| Connections to control (CLI, CI, agents) | TLS 1.3 only, hybrid X25519MLKEM768 key exchange, AES-256-GCM | Protected: recorded traffic stays secret unless both X25519 and ML-KEM-768 are broken | `src/pki.ts`, `src/control/tls-server.ts`. Needs OpenSSL 3.5 on both ends: Node 24.19+ for the CLI, the tug image for control and agents |
| Identities on that connection (CA, control, nodes, operators) | ML-DSA-65 certificates from control's private CA. Installations from before 5.0 keep ECDSA P-256 until they are provisioned again | ML-DSA-65: protected. P-256: exposed to a quantum computer that exists at the time of the attack, not to recordings | `src/pki.ts`. See [Signatures](#signatures) |
| Secrets at rest on control | AES-256-GCM with a random 256-bit master key | Protected | `src/control/secrets.ts` |
| Backup repository passwords, webhook signatures | HMAC-SHA256 keyed by the master key or webhook secret | Protected | `src/backup/destination.ts`, `src/control/notifications.ts` |
| Backups | restic (AES-256 and Poly1305) | Protected | restic |
| Image integrity | SHA-256 digests | Protected | `src/images/` |
| SSH to install and manage hosts | Your OpenSSH client and server | Hybrid on OpenSSH 9.0 and later | Your hosts |
| Public HTTPS on ingress | Caddy (`caddy:2-alpine`), certificates from Let's Encrypt | Hybrid key exchange where the Caddy build offers X25519MLKEM768 (Go 1.24 and later enable it by default). Public certificates are ECDSA or RSA | Caddy and the ACME CA |
| Traffic between nodes | Your network | Depends on that network | You |

Symmetric ciphers and hashes keep about half their bit strength against a quantum computer (Grover's algorithm), so AES-256, HMAC-SHA256 and SHA-256 stay at about 128-bit security. Public-key algorithms are the exposed part: Shor's algorithm breaks RSA, Diffie-Hellman and elliptic curves.

## Key exchange

An attacker who records encrypted traffic today can decrypt it once a large quantum computer exists ("harvest now, decrypt later"). Connections to control carry the values from `tug secret set`, uploaded source, images and certificates, so their key exchange is the part to protect now.

tug sets no key exchange groups and relies on OpenSSL 3.5's defaults, which offer and prefer X25519MLKEM768 on both sides. X25519MLKEM768 combines classical X25519 with ML-KEM-768 (FIPS 203), so a weakness found in either one alone does not expose a recording. The cryptographers who reviewed the November 2026 lattice research recommend hybrids like this one.

`engines.node` is `>=24.19.0`: Node 24.19 bundles OpenSSL 3.5 and reports the group a connection negotiated, which `tug doctor` and the PKI tests read. Node releases before 22.20 and 24.5 bundle OpenSSL 3.0, which has no ML-KEM, and a Node package from a Linux distribution can link the system OpenSSL instead of the bundled one. npm only warns about `engines`, and tug checks what the runtime can do, not its version, at the moment it needs it. Commands that do not connect to control run on any supported runtime. Connecting to an ML-DSA control from a runtime that cannot use ML-DSA fails with `this runtime (Node.js 22.19.0, OpenSSL 3.0.17) cannot use the ML-DSA keys and certificates of control's CA`, naming the runtime. Such a runtime still reaches a P-256 control over classical key exchange, which is why `tug doctor` opens a connection to control and reports the group it negotiated. When control cannot be reached, the check says the group is not verified and whether the running runtime offers the hybrid group. The control and agent image runs Node 26.

Control accepts classical key exchange from such clients, which matters only on a control that still signs with P-256: a client without OpenSSL 3.5 cannot verify an ML-DSA control at all. Refusing classical key exchange changes who can connect, so it needs a major and is a [follow-up](roadmap.md#later--only-if-needed).

## Signatures

A new control creates an ML-DSA-65 CA (FIPS 204, NIST security level 3), and every certificate it signs carries an ML-DSA-65 key: control's server certificate, node certificates, operator credentials and join keys. A broken signature algorithm lets an attacker impersonate control or mint credentials once the break exists, and the CA is valid for 10 years, so tug signs with a post-quantum algorithm from the first install.

ML-DSA-65 is NIST level 3, rated against attacks comparable to breaking AES-192, while ML-DSA-87 (level 5) costs a third more on every handshake. A full handshake with control carries about 32 KB of certificates and signatures, against 42 KB for ML-DSA-87 and 5 KB for ECDSA P-256. [Post-quantum signatures](post-quantum-signatures.md) records the measurements and the options considered.

| Runtime | Verifies ML-DSA certificates | Signs with ML-DSA |
| --- | --- | --- |
| CLI on Node 24.19 or newer from nodejs.org | Yes, through OpenSSL 3.5 | Never needed: control generates operator keys |
| Control and agents in the tug image (Node 26) | Yes | Yes, through WebCrypto |
| A Node package that links an OpenSSL older than 3.5, such as a distribution's `nodejs` package on Debian 12 or Ubuntu 24.04, which ship OpenSSL 3.0, or Node 22 | No: connecting to an ML-DSA control fails with `cannot use the ML-DSA keys and certificates of control's CA` | No |

An ML-DSA-65 credential is about 20 KB as a token, against 2 KB with P-256, and a join key the same. It fits a GitHub Actions secret, which holds 48 KB. Pass one as a file or through a pipe: a terminal prompt cuts a pasted line at 4 KB on Linux and 1 KB on macOS.

A CA keeps its algorithm for life. An installation from before 5.0 keeps its ECDSA P-256 CA, works unchanged, and issues P-256 certificates for new nodes and credentials. `tug doctor` warns about it with `certificates: the control CA signs with ECDSA P-256, which a future quantum computer can forge`.

### Move an installation to ML-DSA-65

tug has no CA rotation, so an installation moves to ML-DSA-65 by being provisioned again with a 5.0 CLI. Keep the old installation serving until the new one has your data:

1. On the old installation, run `tug backup run`, check it with `tug backup list --check`, and save `tug backup password` for each project.
2. Set up a new control on a new host with `tug control setup` ([Getting started](getting-started.md#1-install-tug-and-control)). It creates an ML-DSA-65 CA and a new root credential.
3. Add nodes with `tug node add` on new servers. Adding a server that the old installation still manages takes it away from that installation: its agent then answers only to the new control, and services the old control placed there keep running unmanaged. To reuse a server, move its workloads off and run `tug node remove <node> --teardown` on the old installation first.
4. Set each project's secrets again with `tug secret set`, and create operator and CI credentials with `tug credential create`.
5. Set a backup destination, copy each project's snapshots into its new repository ([Coming from an existing restic setup](migration.md#coming-from-an-existing-restic-setup)), deploy with `tug deploy`, and restore with `tug restore run`.
6. Point DNS at the new ingress, then retire the old servers ([Retire a host](migration.md#retire-a-host)).

Restoring a control backup brings back the CA it was taken from, so a control backup from the old installation brings back P-256: move projects, not the control backup. This sequence has not been run end to end.

## Outside the control port

- SSH: OpenSSH 9.0 made the hybrid `sntrup761x25519-sha512` the default, and OpenSSH 10.0 made it `mlkem768x25519-sha256`. Run `ssh -v <host> 2>&1 | grep 'kex: algorithm'` to see which one a connection uses. The root credential travels over SSH during `tug setup`.
- Registries, S3 and other backup storage: the Docker daemon and restic are Go programs, so they negotiate X25519MLKEM768 when built with Go 1.24 or later and the server supports it. Backup contents are already encrypted by restic, but the storage credentials ride on that connection.
- Traffic between nodes: tug does not encrypt it ([Networking](networking.md#bring-your-own-network)). A WireGuard tunnel uses X25519 for its handshake, and its optional preshared key adds a symmetric layer that a quantum computer cannot break.

## Next steps

Run `tug doctor` on every machine and CI runner that holds a credential. If `key_exchange` fails, see [Troubleshooting](troubleshooting.md#find-the-message).
