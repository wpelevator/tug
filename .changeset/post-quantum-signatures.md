---
'@wpelevator/tug': major
---

Post-quantum signatures and key exchange. Before you upgrade, run every CLI, CI runner and laptop on Node.js 24.19 or newer from nodejs.org (was 22.18), then upgrade with `tug upgrade` through to the last node; the steps are in [Upgrading to 5.0](docs/releases.md#upgrading-to-50-post-quantum-signatures).

- A new control creates an ML-DSA-65 CA (FIPS 204), and every certificate it issues (control, nodes, operators, join keys) carries an ML-DSA-65 key.
- An existing control keeps its ECDSA P-256 CA and works unchanged. `tug doctor` warns about it, and an installation moves to ML-DSA-65 by being provisioned again ([Move an installation to ML-DSA-65](docs/cryptography.md#move-an-installation-to-ml-dsa-65)).
- A runtime that cannot use ML-DSA (Node 22, or a Node linked to OpenSSL 3.0) still runs local commands and reaches a P-256 control; connecting to an ML-DSA control fails with a message naming the runtime, and `tug doctor` reports it as `control_connection`.
- Connections to control use hybrid X25519MLKEM768 key exchange from OpenSSL 3.5. `tug doctor` adds a `key_exchange` check that opens a connection to control, fails a classical group naming the side that lacks ML-KEM, and says "not verified" when control is unreachable.
- The image runs Node 26. A control backup taken from an ML-DSA control cannot be restored by 4.x.
- New docs: [Cryptography](docs/cryptography.md) lists what tug encrypts and signs; [Post-quantum signatures](docs/post-quantum-signatures.md) records the evaluation behind ML-DSA-65.
