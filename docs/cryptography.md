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
| Identities on that connection (CA, control, nodes, operators) | ECDSA P-256 certificates from control's private CA | Exposed to a quantum computer that exists at the time of the attack, not to recordings | `src/pki.ts`. See [Signatures](#signatures) |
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

`engines.node` is `>=24.19.0`: Node 24.19 bundles OpenSSL 3.5 and reports the group a connection negotiated, which `tug doctor` and the PKI tests read. Node releases before 22.20 and 24.5 bundle OpenSSL 3.0, which has no ML-KEM, and a Node package from a Linux distribution can link the system OpenSSL instead of the bundled one. npm only warns about `engines`, and such a CLI still connects over classical key exchange, which is why `tug doctor` opens a connection to control and reports the group it negotiated. When control cannot be reached, the check reports whether the running runtime offers the hybrid group. The control and agent image runs Node 24.

Control accepts classical key exchange from such clients. Requiring the hybrid group would refuse them, which is a breaking change to the wire protocol and waits for a major.

## Signatures

Control's CA, its server certificate and every node and operator certificate use ECDSA P-256. A broken signature algorithm lets an attacker impersonate control or mint credentials, but only once the break exists. Recordings do not help, so signatures are less urgent than key exchange. The CA is valid for 10 years and tug has no CA rotation yet, so the move to post-quantum signatures has to start well before a quantum computer can forge them. [Post-quantum signatures](post-quantum-signatures.md) records which replacements work on tug's runtime today and the planned migration.

## Outside the control port

- SSH: OpenSSH 9.0 made the hybrid `sntrup761x25519-sha512` the default, and OpenSSH 10.0 made it `mlkem768x25519-sha256`. Run `ssh -v <host> 2>&1 | grep 'kex: algorithm'` to see which one a connection uses. The root credential travels over SSH during `tug setup`.
- Registries, S3 and other backup storage: the Docker daemon and restic are Go programs, so they negotiate X25519MLKEM768 when built with Go 1.24 or later and the server supports it. Backup contents are already encrypted by restic, but the storage credentials ride on that connection.
- Traffic between nodes: tug does not encrypt it ([Networking](networking.md#bring-your-own-network)). A WireGuard tunnel uses X25519 for its handshake, and its optional preshared key adds a symmetric layer that a quantum computer cannot break.

## Next steps

Run `tug doctor` on every machine and CI runner that holds a credential. If `key_exchange` fails, see [Troubleshooting](troubleshooting.md#find-the-message).
