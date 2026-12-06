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
| Identities on that connection (CA, control, nodes, operators) | ML-DSA-87 certificates from control's private CA. Installations from before 5.0 keep ECDSA P-256 until they rotate the CA | ML-DSA-87: protected. P-256: exposed to a quantum computer that exists at the time of the attack, not to recordings | `src/pki.ts`. See [Signatures](#signatures) |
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

`engines.node` is `>=24.19.0`: Node 24.19 bundles OpenSSL 3.5 and reports the group a connection negotiated, which `tug doctor` and the PKI tests read. Node releases before 22.20 and 24.5 bundle OpenSSL 3.0, which has no ML-KEM, and a Node package from a Linux distribution can link the system OpenSSL instead of the bundled one. npm only warns about `engines`, and such a CLI still connects over classical key exchange, which is why `tug doctor` opens a connection to control and reports the group it negotiated. When control cannot be reached, the check says the group is not verified and whether the running runtime offers the hybrid group. The control and agent image runs Node 26.

Control accepts classical key exchange from such clients, which matters only on a control that still signs with P-256: a client without OpenSSL 3.5 cannot verify an ML-DSA control at all. Refusing classical key exchange changes who can connect, so it needs a major and is a [follow-up](roadmap.md#later--only-if-needed).

## Signatures

A new control creates an ML-DSA-87 CA (FIPS 204, NIST security level 5), and every certificate it signs carries an ML-DSA-87 key: control's server certificate, node certificates, operator credentials and join keys. A broken signature algorithm lets an attacker impersonate control or mint credentials once the break exists, and the CA is valid for 10 years, so tug signs with a post-quantum algorithm from the first install. [Post-quantum signatures](post-quantum-signatures.md) records why ML-DSA-87 and what it costs.

| Runtime | Verifies ML-DSA certificates | Signs with ML-DSA |
| --- | --- | --- |
| CLI on Node 24.19 or newer from nodejs.org | Yes, through OpenSSL 3.5 | Never needed: control generates operator keys |
| Control and agents in the tug image (Node 26) | Yes | Yes, through WebCrypto |
| A Node package that links an OpenSSL older than 3.5, such as a distribution's `nodejs` package on Debian 12 or Ubuntu 24.04, which ship OpenSSL 3.0 | No: connections to an ML-DSA control fail | No |

An installation from before 5.0 keeps its ECDSA P-256 CA and works unchanged. Control signs with whatever algorithm its CA uses, so a P-256 control issues P-256 certificates until you rotate its CA.

### Move an installation to ML-DSA-87

Rotating the CA creates an ML-DSA-87 CA that signs from then on, while the P-256 CA stays trusted, so nothing is cut off:

```sh
tug control ca rotate
```

```text
current CA: ML-DSA-87, fingerprint 8bdfae3777aa57c3, expires 2036-12-03
legacy CA:  ECDSA P-256, fingerprint bc792ad9589bbcf2, expires 2036-12-03 (rotation in progress)
  credentials still on it: root; run tug credential rotate with each
  tug control ca finish drops the legacy CA once this list is empty
```

During the rotation:

- Each client asks control for the name derived from the CA it pins, and control answers with the matching certificate chain. Credentials and nodes on the P-256 CA keep working, and everything new (operator credentials, join keys, nodes added with `tug node add`) comes from the ML-DSA-87 CA.
- Nodes move on their own. At its next poll a node on the P-256 CA generates an ML-DSA-87 key, control certifies it, and the node switches to the new CA. Control accepts the old key until the new one connects, so a node that crashes halfway keeps working and retries. Nodes need a 5.0 agent: run `tug node upgrade --all` before rotating.
- Operator credentials move with `tug credential rotate`, run with each credential. It replaces the key and certificate and keeps the name, role, projects and expiry. A credential file is rewritten in place. A credential from `TUG_CREDENTIAL` (CI) is printed for you to store as the new secret, because the old one stops working at once.

`tug control ca` lists what still depends on the P-256 CA. When the list is empty, drop it:

```sh
tug control ca finish
```

```text
current CA: ML-DSA-87, fingerprint 8bdfae3777aa57c3, expires 2036-12-03
```

`finish` refuses while a node or credential still holds a P-256 certificate and names them. `--force` drops the P-256 CA anyway, and what still holds its certificates is cut off: a node then needs `tug node repair`, an operator credential is replaced by an admin with `tug credential create` under a new name, and root is recovered on the control host with `tug setup --recover-root`.

The same commands rotate an ML-DSA-87 CA before it expires (`tug control ca rotate --algorithm ml-dsa-87`). A control backup taken after the rotation holds ML-DSA keys that tug 4.x cannot read, so it can only be restored by 5.0 or newer.

## Outside the control port

- SSH: OpenSSH 9.0 made the hybrid `sntrup761x25519-sha512` the default, and OpenSSH 10.0 made it `mlkem768x25519-sha256`. Run `ssh -v <host> 2>&1 | grep 'kex: algorithm'` to see which one a connection uses. The root credential travels over SSH during `tug setup`.
- Registries, S3 and other backup storage: the Docker daemon and restic are Go programs, so they negotiate X25519MLKEM768 when built with Go 1.24 or later and the server supports it. Backup contents are already encrypted by restic, but the storage credentials ride on that connection.
- Traffic between nodes: tug does not encrypt it ([Networking](networking.md#bring-your-own-network)). A WireGuard tunnel uses X25519 for its handshake, and its optional preshared key adds a symmetric layer that a quantum computer cannot break.

## Next steps

Run `tug doctor` on every machine and CI runner that holds a credential. If `key_exchange` fails, see [Troubleshooting](troubleshooting.md#find-the-message).
