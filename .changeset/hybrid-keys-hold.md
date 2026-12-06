---
'@wpelevator/tug': patch
---

Require Node.js 24.19 or newer (was 22.18). Node 24.19 bundles OpenSSL 3.5, whose hybrid post-quantum key exchange (X25519MLKEM768) keeps connections to control secret from traffic recorded now and decrypted later by a quantum computer, and it reports the group each connection negotiated. `tug doctor` adds a `key_exchange` check that opens a connection to control and fails on a classical group, naming whether this machine or control lacks ML-KEM. Run tug from a nodejs.org build: a distribution's Node package can link an older system OpenSSL. New docs: [Cryptography](docs/cryptography.md) lists what tug encrypts and signs and its post-quantum status, and [Post-quantum signatures](docs/post-quantum-signatures.md) evaluates replacements for the ECDSA P-256 certificates.
