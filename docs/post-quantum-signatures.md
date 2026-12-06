# Post-quantum signatures: replacing ECDSA P-256 (evaluation)

Status: evaluated 6 December 2026 against `3a38a40`; built in 5.0 with ML-DSA-65 for the CA and every leaf, and without the CA rotation the plan proposed ([Outcome](#outcome)). The SLH-DSA root is not built. This record compares replacements for the ECDSA P-256 certificates of control's private CA, with measurements on tug's own TLS settings and certificate code, and the plan it led to. The operator guide is [Cryptography](cryptography.md#signatures).

## Verdict

The verdict as evaluated. 5.0 moved to ML-DSA-65 without the CA rotation it calls for ([Outcome](#outcome)).

Move to ML-DSA (FIPS 204), and make that move a configuration change through crypto agility and CA rotation, which tug lacks today and needs anyway for its 10-year CA.

- tug's existing certificate code already works with ML-DSA on Node 24.19 and 26: `@peculiar/x509` builds ML-DSA certificates and verifies ML-DSA CSRs through WebCrypto, mutual TLS with tug's server options succeeds, and `peerIdentity` reads the identity. What blocks it is the hard-coded P-256 in `src/pki.ts`.
- Only control and agents sign. They run in tug's image, so the image's Node decides issuance. Node 26 offers ML-DSA in WebCrypto without the experimental warning Node 24 prints, so the image moves to Node 26 with this work, and the CLI floor stays at Node 24.19.
- A control can serve a P-256 chain and an ML-DSA chain side by side, so existing clients keep working while trust moves over, provided clients trust the new CA before control presents it.
- A root on a different mathematical foundation from the leaves (SLH-DSA, hash-based) is affordable to sign with natively, but WebCrypto has no SLH-DSA, so it needs a signing path outside `@peculiar/x509`'s provider. Decide on it when building step 1 of the plan.

## Why now

On 30 November 2026 Anthropic published four papers with a quantum attack on structured lattices, the math under ML-KEM and ML-DSA. The attack is impractical: for the smallest parameter sets the review group estimates far more than 2^1000 quantum operations. Anthropic says the results "lower our long-term confidence in structured lattices", and still calls ML-KEM and ML-DSA "two of the strongest public key algorithms available". On 2 and 3 December the NSA advised national security systems to "immediately accelerate the transition to post-quantum cryptography", citing undisclosed AI-found discoveries, and a joint ONCD, NSA and CISA statement said they "do not present an immediate and widespread threat". Eight technology companies, among them Anthropic, OpenAI, Google and Cloudflare, urged migration as soon as possible. Reuters reported, citing the Financial Times, that the undisclosed flaws do not affect RSA, and Cloudflare's chief executive told a user to assume RSA and elliptic curves are affected. Neither claim has been confirmed.

The review group's recommendations shape this record: keep migrating, "choose the highest security level each application can support", use "hybrids that combine schemes based on different mathematical foundations", and design "agile systems so that individual schemes can be replaced quickly".

Sources: [Tenable FAQ on the lattice papers](https://www.tenable.com/blog/anthropics-lattice-cryptography-papers-what-they-mean-for-post-quantum-security), [paddo.dev summary](https://paddo.dev/blog/it-was-lattices/), [Reuters via CBC](https://www.cbc.ca/news/world/us-ai-tech-cryptography-joint-warning-9.7446062).

## Where P-256 anchors trust in tug

As of the evaluated commit `3a38a40`. 5.0 replaced these constants with a signature profile per CA ([Outcome](#outcome)).

| Place | What is hard-coded | What a forged signature gives an attacker |
| --- | --- | --- |
| CA (`Pki.create` in `src/pki.ts`) | `KEY_ALG` P-256 and `SIGNING` ECDSA with SHA-256, 10-year lifetime, no rotation | Any certificate, including an admin operator credential. The CA's public key is in every credential |
| Leaf certificates (`signLeaf`) | Same constants; 90-day node and server certificates, operator certificates up to 365 days | One identity until the certificate expires or is revoked |
| CSR verification (`verifyCsr`) | Rejects any key that is not ECDSA P-256 | Nothing; this is what blocks a new algorithm |
| Identity (`hashSpki`) | SHA-256 of the SubjectPublicKeyInfo, algorithm-neutral | Nothing |
| Control name (`controlNameFromCa`) | Derived from the CA's key hash, so a new CA means a new control name | Nothing, but CA rotation has to carry both names during the switch |

## Options

| Option | Post-quantum | Different math from ML-KEM | Works with tug's code on Node 24.19 | Verdict |
| --- | --- | --- | --- | --- |
| Keep ECDSA P-256 | No | Yes | Yes | Falls to Shor's algorithm, and is the curve family the unconfirmed reports point at |
| ECDSA P-384 | No | Yes | Yes | Same family as P-256, so no hedge against either threat |
| Ed25519 | No | Yes | Yes | Elliptic curve as well, so no hedge |
| RSA-3072 | No | Yes | Yes | Hedges only an elliptic-curve-specific classical break, still falls to Shor's algorithm and means a second migration. Keep as an emergency fallback once agility exists |
| ML-DSA-44, -65 or -87 | Yes | No (lattices, like ML-KEM) | Yes, through WebCrypto (experimental on Node 24, not on Node 26) | Recommended for leaves, at ML-DSA-87 |
| SLH-DSA root, ML-DSA leaves | Yes | Root yes (hash-based) | TLS yes; signing only through `KeyObject`, since WebCrypto has no SLH-DSA | Candidate root, needs a signing path outside WebCrypto |
| Composite ML-DSA with ECDSA certificates | Yes | Yes | No: OpenSSL 3.5 and Node have no composite signatures | The hybrid the review group describes for signatures. Revisit when OpenSSL supports it |
| Serving a P-256 chain and an ML-DSA chain side by side | Transition mechanism | | Yes (measured) | Use for the switch |

## Measurements

`tools/scripts/pq-signature-lab.mjs` builds a CA, a control server certificate and an operator client certificate per algorithm with tug's certificate profile, runs mutual TLS with `serverTlsOptions` from `src/control/tls-server.ts`, and calls tug's certificate helpers on the result. Post-quantum keys come from `@noble/post-quantum` 0.7.1, so it runs on any Node with OpenSSL 3.5; the script's header says how to run it without adding a dependency. Results on Node 22.23.5 with OpenSSL 3.5.9:

| CA / leaves | Handshake | Identity read by `peerIdentity` | Bytes per full handshake | ms per handshake (loopback) | Leaf certificate |
| --- | --- | --- | --- | --- | --- |
| ECDSA P-256 | ok | `tug:operator:lab` | 4878 | 4.6 | 386 B |
| ECDSA P-384 | ok | `tug:operator:lab` | 5189 | 7.7 | 449 B |
| Ed25519 | ok | `tug:operator:lab` | 4605 | 3.9 | 321 B |
| RSA-3072 | ok | `tug:operator:lab` | 8113 | 6.2 | 1039 B |
| ML-DSA-44 | ok | `tug:operator:lab` | 23964 | 4.7 | 3983 B |
| ML-DSA-65 | ok | `tug:operator:lab` | 31858 | 5.8 | 5512 B |
| ML-DSA-87 | ok | `tug:operator:lab` | 42322 | 6.5 | 7469 B |
| ML-DSA-87 / ML-DSA-65 | ok | `tug:operator:lab` | 38407 | 6.4 | 6829 B |
| SLH-DSA-SHA2-128s / ML-DSA-65 | ok | `tug:operator:lab` | 46236 | 6.2 | 10058 B |
| SLH-DSA-SHA2-192s / ML-DSA-87 | ok | `tug:operator:lab` | 83702 | 7.0 | 19067 B |
| SLH-DSA-SHA2-256s / ML-DSA-87 | ok | `tug:operator:lab` | 138049 | 8.4 | 32635 B |

For every row `controlNameFromCa`, `certKeyHash`, `assertKeyMatchesCertificate` and `validateInstalledCertificate` succeeded on the new keys.

With ML-DSA-65 the refusals hold: a client that trusts a different CA fails with `CERT_SIGNATURE_FAILURE`, control refuses a client certificate from a different CA with `ERR_SSL_PROVIDER_SIGNATURE_FAILURE`, and a client without a certificate gets `ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED`.

A control serving both a P-256 and an ML-DSA-65 chain and trusting both CAs:

| Client | Result |
| --- | --- |
| P-256 certificate, OpenSSL 3.5, trusts only the old CA | Fails with `SELF_SIGNED_CERT_IN_CHAIN`: OpenSSL 3.5 advertises ML-DSA, so control presents the ML-DSA chain |
| P-256 certificate, offering only classical signature algorithms as OpenSSL 3.0 does | ok, control presents the P-256 chain |
| P-256 certificate, OpenSSL 3.5, trusts both CAs | ok, control presents the ML-DSA chain and accepts the P-256 client certificate |
| ML-DSA-65 certificate, trusts both CAs | ok |

Node 22 cannot sign with ML-DSA outside TLS (`crypto.sign` fails with `ERR_OSSL_EVP_PROVIDER_SIGNATURE_NOT_SUPPORTED`), which is why the algorithm table uses `@noble/post-quantum`. The script's native sections, on Node 24.19.0 (OpenSSL 3.5.7) and 26.14.0 (OpenSSL 3.5.9), `crypto.generateKeyPairSync` and `crypto.sign` over a 600-byte message:

| Algorithm | Sign, Node 24.19 | Sign, Node 26.14 | Verify, Node 26.14 | Signature |
| --- | --- | --- | --- | --- |
| ML-DSA-44 | 0.38 ms | 0.45 ms | 0.08 ms | 2420 B |
| ML-DSA-65 | 0.66 ms | 0.60 ms | 0.12 ms | 3309 B |
| ML-DSA-87 | 0.85 ms | 0.76 ms | 0.19 ms | 4627 B |
| SLH-DSA-SHA2-128s | 250 ms | 238 ms | 0.25 ms | 7856 B |
| SLH-DSA-SHA2-192s | 510 ms | 543 ms | 0.49 ms | 16224 B |
| SLH-DSA-SHA2-256s | 485 ms | 475 ms | 0.66 ms | 29792 B |

Through tug's code path on both versions, WebCrypto keys with `@peculiar/x509` 3.1.0: an ML-DSA-87 CA with ML-DSA-87 or ML-DSA-65 leaves verifies the leaves' CSRs, completes mutual TLS with `serverTlsOptions`, `peerIdentity` reads `tug:operator:lab`, and the client reports `X25519MLKEM768` as the negotiated group. Node 24.19 prints `ExperimentalWarning: The ML-DSA-87 Web Crypto API algorithm is an experimental feature`; Node 26.14 prints none. An SLH-DSA CA fails with `NotSupportedError: Unrecognized algorithm name`, because WebCrypto has no SLH-DSA on either version.

## What the measurements mean

- Handshake size matters little. undici keeps connections to control alive, and agents hold a wake socket, so full handshakes happen when a connection opens. A full ML-DSA-87 handshake costs about 42 KB against 5 KB today.
- Signing cost is negligible for ML-DSA. An SLH-DSA root at about half a second per signature signs only at issuance and renewal, which is tolerable, but every handshake carries two SLH-DSA signatures: SLH-DSA-SHA2-192s doubles the ML-DSA-87 handshake and 256s triples it.
- The CLI only presents its key during the TLS handshake, which OpenSSL handles, and checks a certificate against its key with `KeyObject`. Neither needs WebCrypto ML-DSA, so the CLI floor does not depend on this migration.

## Recommendation

The recommendation as evaluated, kept for the record. 5.0 differs from it: ML-DSA-65 leaves and CA, no SLH-DSA root yet ([Outcome](#outcome)).

| Role | Algorithm | Reason |
| --- | --- | --- |
| Leaf certificates (control server, nodes, operators) | ML-DSA-87 (5.0 ships ML-DSA-65, see [Outcome](#outcome)) | Highest ML-DSA level, the CNSA 2.0 choice, about 10 KB more per full handshake than ML-DSA-65 |
| Root CA | ML-DSA-87, or SLH-DSA-SHA2-192s if a `KeyObject` signing path for the CA is accepted | With an SLH-DSA root, a structured-lattice break would expose short-lived leaves that can be reissued under the same root, instead of the root itself |
| Key exchange | X25519MLKEM768 (in place) | Hybrid; revisit X25519MLKEM1024 or a non-lattice KEM when OpenSSL offers them by default |
| Runtime | CLI on Node 24.19+, control and agent image on Node 26 | Only the image signs, and Node 26 has stable WebCrypto ML-DSA |

## Plan

The plan as proposed, kept for the record. 5.0 built steps 1 and 3 and dropped step 2, the CA rotation ([Outcome](#outcome)).

1. Crypto agility with no default change: replace `KEY_ALG` and `SIGNING` with a signature profile chosen per CA, let `verifyCsr` accept the profile's leaf algorithms, and generate keys through the profile. Move the image to Node 26. Unit tests run with ML-DSA keys.
2. CA rotation, needed for the 10-year CA regardless: a new CA that control trusts alongside the old one, credentials and agents that receive both CAs before control presents the new chain, leaves reissued under the new CA at renewal, a server certificate that carries both control names, then retirement of the old CA. The credential file stays `v: 1` only if a CA bundle in `ca` and the control name derived from its first certificate keep working in older releases of the major; otherwise it is a format change that needs a major.
3. New installations default to the post-quantum profile, and existing ones migrate with the rotation command. Shorten the CA lifetime once rotation is routine.
4. Optional, needs a major: refuse classical key exchange on the control port.

## Outcome

5.0 shipped steps 1 and 3 in one major, with two decisions that differ from the plan:

- **ML-DSA-65, not ML-DSA-87, for the CA and every leaf.** Level 3 keeps a full handshake at about 32 KB instead of 42 KB, and the review group's "highest level each application can support" is weighed against that cost on every connection that opens. The algorithm is read from the key material, so a later move to ML-DSA-87 is a new constant and a new installation, not new code.
- **No CA rotation (step 2).** A CA keeps its algorithm for life, an installation from before 5.0 keeps signing with P-256, and moving to ML-DSA-65 means provisioning a new installation ([Cryptography](cryptography.md#move-an-installation-to-ml-dsa-65)). A rotation was built and tested on the 5.0 branch, then removed before release because few installations exist and it cost more than a reprovision saves. Without the old CA's key at hand, operator credentials could not move on their own anyway: each holder would rotate by hand. The rotation needed:
  - two server chains selected by the control name each client asks for (SNI), with the legacy chain as the default context, because on Node 24 an ML-DSA default context keeps its certificate when SNI selects a P-256 one;
  - the trusted CAs passed to Node as a list, because one PEM string that mixes ML-DSA and ECDSA CAs makes Node refuse every client certificate;
  - nodes rekeying through a dedicated route, with the new key stored as the node's next key so that a crash on either side keeps the node working;
  - a schema step recording which CA issued each node and credential.

The default changed with the major instead of after an opt-in minor, because a 5.0 control's ML-DSA backup cannot be read by 4.x anyway. Step 4 (refusing classical key exchange) is not done.

## Open questions

- Whether the standalone binary's runtime (Bun, BoringSSL) negotiates X25519MLKEM768 and accepts ML-DSA certificates ([Standalone binary](standalone-binary.md)).
