---
'@wpelevator/tug': major
---

Post-quantum signatures and key exchange. Before you upgrade, run every CLI, CI runner and laptop on Node.js 24.19 or newer from nodejs.org (was 22.18), then upgrade with `tug upgrade` through to the last node; the steps are in [Upgrading to 5.0](docs/releases.md#upgrading-to-50-post-quantum-signatures).

- A new control creates an ML-DSA-87 CA (FIPS 204), and every certificate it issues (control, nodes, operators, join keys) carries an ML-DSA-87 key. An existing control keeps its ECDSA P-256 CA and works unchanged.
- `tug control ca rotate` moves a control to a new CA, ML-DSA-87 by default, with both CAs trusted until `tug control ca finish`. Control presents each client the chain of the CA it pins, nodes rekey on their own, and each operator credential moves with the new `tug credential rotate`. `tug control ca` shows what still depends on the old CA.
- Connections to control use hybrid X25519MLKEM768 key exchange from OpenSSL 3.5. `tug doctor` adds a `key_exchange` check that opens a connection to control, fails a classical group naming the side that lacks ML-KEM, and says "not verified" when control is unreachable.
- The image runs Node 26. A control backup taken from an ML-DSA control cannot be restored by 4.x.
- New docs: [Cryptography](docs/cryptography.md) lists what tug encrypts and signs and how to rotate the CA; [Post-quantum signatures](docs/post-quantum-signatures.md) records the evaluation behind ML-DSA-87.
