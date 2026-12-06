#!/usr/bin/env node
// Which signature algorithms can replace ECDSA P-256 in tug's mTLS on the running Node/OpenSSL?
//
// For each algorithm it builds a CA, a control server certificate and an operator client certificate, runs real
// mutual-TLS handshakes with tug's own server options, and calls tug's certificate helpers on the result. It also checks
// that foreign certificates are refused, tries a control serving an ECDSA and an ML-DSA chain side by side, and measures
// what the runtime's crypto API can sign with.
//
// The algorithm table builds post-quantum keys with @noble/post-quantum (pure JavaScript), so it also runs on a Node
// without a native ML-DSA API (before 24.6). Where the runtime has one, the last two sections measure native signing and
// tug's own path: WebCrypto keys through @peculiar/x509. @noble/post-quantum is not a tug dependency: install it anywhere and pass its package directory in NOBLE_POST_QUANTUM, or install it without saving:
//
//   npm install --prefix /tmp/pq-lab @noble/post-quantum@0.7.1
//   NOBLE_POST_QUANTUM=/tmp/pq-lab/node_modules/@noble/post-quantum node tools/scripts/pq-signature-lab.mjs
//
// The results are recorded in docs/post-quantum-signatures.md.
import 'reflect-metadata';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import * as x509 from '@peculiar/x509';
import { AsnConvert, OctetString } from '@peculiar/asn1-schema';
import * as asn from '@peculiar/asn1-x509';
import { PrivateKeyInfo } from '@peculiar/asn1-pkcs8';
import * as pki from '../../src/pki.ts';
import { serverTlsOptions } from '../../src/control/tls-server.ts';

let noble;
try {
  const base = process.env.NOBLE_POST_QUANTUM
    ? `${pathToFileURL(process.env.NOBLE_POST_QUANTUM).href}/`
    : '@noble/post-quantum/';
  noble = { ...(await import(`${base}ml-dsa.js`)), ...(await import(`${base}slh-dsa.js`)) };
} catch {
  console.error('@noble/post-quantum not found: see the comment at the top of this script');
  process.exit(1);
}
x509.cryptoProvider.set(crypto.webcrypto);

// Post-quantum algorithms: X.509 OIDs from RFC 9881 (ML-DSA) and RFC 9909 (SLH-DSA).
const PQ = {
  'ML-DSA-44': { oid: '2.16.840.1.101.3.4.3.17', impl: noble.ml_dsa44 },
  'ML-DSA-65': { oid: '2.16.840.1.101.3.4.3.18', impl: noble.ml_dsa65 },
  'ML-DSA-87': { oid: '2.16.840.1.101.3.4.3.19', impl: noble.ml_dsa87 },
  'SLH-DSA-SHA2-128s': { oid: '2.16.840.1.101.3.4.3.20', impl: noble.slh_dsa_sha2_128s },
  'SLH-DSA-SHA2-192s': { oid: '2.16.840.1.101.3.4.3.22', impl: noble.slh_dsa_sha2_192s },
  'SLH-DSA-SHA2-256s': { oid: '2.16.840.1.101.3.4.3.24', impl: noble.slh_dsa_sha2_256s },
};
// Classical algorithms through WebCrypto: [key generation, signing algorithm].
const CLASSICAL = {
  'ECDSA P-256': [
    { name: 'ECDSA', namedCurve: 'P-256' },
    { name: 'ECDSA', hash: 'SHA-256' },
  ],
  'ECDSA P-384': [
    { name: 'ECDSA', namedCurve: 'P-384' },
    { name: 'ECDSA', hash: 'SHA-384' },
  ],
  Ed25519: [{ name: 'Ed25519' }, { name: 'Ed25519' }],
  'RSA-3072': [
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 3072,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    { name: 'RSASSA-PKCS1-v1_5' },
  ],
};
const SPKI_NAMES = {
  '1.2.840.10045.2.1': 'ECDSA',
  '1.3.101.112': 'Ed25519',
  '1.2.840.113549.1.1.1': 'RSA',
  ...Object.fromEntries(Object.entries(PQ).map(([name, { oid }]) => [oid, name])),
};
const CONTROL_NAME = 'control-lab.tug';
const URI = 'tug:operator:lab';

const toPem = (der, label) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der)
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd()}\n-----END ${label}-----\n`;
const arrayBuffer = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

/** A key: `spki` (DER), `keyPem` (PKCS#8, when TLS can use it) and either WebCrypto `keys` or a post-quantum `sign`. */
async function newKey(name) {
  if (PQ[name]) {
    const { oid, impl } = PQ[name];
    const seed = crypto.randomBytes(impl.lengths.seed);
    const { publicKey, secretKey } = impl.keygen(seed);
    const algorithm = new asn.AlgorithmIdentifier({ algorithm: oid });
    const spki = AsnConvert.serialize(
      new asn.SubjectPublicKeyInfo({ algorithm, subjectPublicKey: arrayBuffer(publicKey) }),
    );
    // ML-DSA private keys in the RFC 9881 seed form, [0] IMPLICIT OCTET STRING (SIZE 32), which OpenSSL 3.5 expands.
    const keyPem = name.startsWith('ML-DSA')
      ? toPem(
          AsnConvert.serialize(
            new PrivateKeyInfo({
              version: 0,
              privateKeyAlgorithm: algorithm,
              privateKey: new OctetString(Buffer.concat([Buffer.from([0x80, 0x20]), seed])),
            }),
          ),
          'PRIVATE KEY',
        )
      : null;
    return {
      name,
      spki,
      keyPem,
      sigAlg: algorithm,
      sign: async (tbs) => impl.sign(new Uint8Array(tbs), secretKey),
    };
  }
  const [generate, signing] = CLASSICAL[name];
  const keys = await crypto.webcrypto.subtle.generateKey(generate, true, ['sign', 'verify']);
  return {
    name,
    keys,
    signing,
    spki: new Uint8Array(await crypto.webcrypto.subtle.exportKey('spki', keys.publicKey)),
    keyPem: toPem(await crypto.webcrypto.subtle.exportKey('pkcs8', keys.privateKey), 'PRIVATE KEY'),
  };
}

let templateKeys;
/**
 * A certificate with tug's profile (CA, control server or client with a URI SAN). Classical keys go straight through
 * @peculiar/x509. For post-quantum keys a P-256 template carries the extensions, then its key and signature are replaced.
 */
async function certificate({ subject, signer, ca = false, kind }) {
  templateKeys ??= await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const now = Date.now();
  const name = ca ? 'CN=Lab CA' : kind === 'server' ? 'CN=tug-control' : 'CN=tug-client';
  const san =
    kind === 'server'
      ? [
          { type: 'dns', value: CONTROL_NAME },
          { type: 'ip', value: '127.0.0.1' },
        ]
      : [{ type: 'url', value: URI }];
  const extensions = ca
    ? [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(
          x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
          true,
        ),
      ]
    : [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension(
          [kind === 'server' ? x509.ExtendedKeyUsage.serverAuth : x509.ExtendedKeyUsage.clientAuth],
          true,
        ),
        new x509.SubjectAlternativeNameExtension(san, false),
      ];
  const classical = Boolean(signer.keys && subject.keys);
  const template = await x509.X509CertificateGenerator.create({
    serialNumber: `0${crypto.randomBytes(15).toString('hex')}`,
    subject: name,
    issuer: ca ? name : 'CN=Lab CA',
    notBefore: new Date(now - pki.BACKDATE_MS),
    notAfter: new Date(now + 86_400_000),
    signingAlgorithm: classical ? signer.signing : { name: 'ECDSA', hash: 'SHA-256' },
    publicKey: classical ? subject.keys.publicKey : templateKeys.publicKey,
    signingKey: classical ? signer.keys.privateKey : templateKeys.privateKey,
    extensions,
  });
  if (classical) return template.toString('pem');
  const cert = AsnConvert.parse(template.rawData, asn.Certificate);
  cert.tbsCertificate.subjectPublicKeyInfo = AsnConvert.parse(
    subject.spki,
    asn.SubjectPublicKeyInfo,
  );
  cert.tbsCertificate.signature = signer.sigAlg;
  cert.signatureAlgorithm = signer.sigAlg;
  cert.signatureValue = arrayBuffer(
    new Uint8Array(await signer.sign(AsnConvert.serialize(cert.tbsCertificate))),
  );
  return toPem(AsnConvert.serialize(cert), 'CERTIFICATE');
}

/** A CA and a server and client certificate signed by it. */
async function credentials(caAlg, leafAlg) {
  const [ca, server, client] = await Promise.all([newKey(caAlg), newKey(leafAlg), newKey(leafAlg)]);
  return {
    ca: await certificate({ subject: ca, signer: ca, ca: true }),
    server: {
      cert: await certificate({ subject: server, signer: ca, kind: 'server' }),
      key: server.keyPem,
    },
    client: {
      cert: await certificate({ subject: client, signer: ca, kind: 'client' }),
      key: client.keyPem,
    },
  };
}

const spkiName = (der) =>
  SPKI_NAMES[
    AsnConvert.parse(der, asn.Certificate).tbsCertificate.subjectPublicKeyInfo.algorithm.algorithm
  ] ?? 'unknown';

/** Runs `fn(port, verdicts)` against a TLS server; `verdicts` collects the server's accept or reject decisions. */
async function withServer(options, fn) {
  const verdicts = [];
  const srv = tls.createServer(options, (socket) => socket.end('app-data'));
  srv.on('secureConnection', (socket) => {
    let identity;
    try {
      identity = pki.peerIdentity(socket)?.uri ?? 'none';
    } catch (e) {
      identity = `peerIdentity throws ${e.code ?? e.message}`;
    }
    verdicts.push({ accepted: true, identity });
  });
  srv.on('tlsClientError', (e) =>
    verdicts.push({ accepted: false, error: e.code ?? e.message.split('\n')[0] }),
  );
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    return await fn(srv.address().port, verdicts);
  } finally {
    srv.close();
  }
}

/** One client connection: whether application data arrived, bytes on the wire and the server certificate's key type. */
function connect(port, options) {
  return new Promise((resolve) => {
    const raw = net.connect(port, '127.0.0.1');
    const socket = tls.connect({
      socket: raw,
      servername: CONTROL_NAME,
      minVersion: 'TLSv1.3',
      ...options,
    });
    let data = '';
    let serverKey = null;
    let group = null;
    socket.on('secureConnect', () => {
      const der = socket.getPeerCertificate(false)?.raw;
      serverKey = der ? spkiName(der) : null;
      group = pki.negotiatedGroup(socket);
    });
    socket.on('data', (d) => (data += d));
    socket.on('end', () =>
      resolve({
        appData: data === 'app-data',
        bytes: raw.bytesRead + raw.bytesWritten,
        serverKey,
        group,
      }),
    );
    socket.on('error', (e) =>
      resolve({ appData: false, error: e.code ?? e.message.split('\n')[0] }),
    );
  });
}

function helperResults(set) {
  const results = [];
  const check = (name, fn) => {
    try {
      fn();
      results.push(`${name} ok`);
    } catch (e) {
      results.push(`${name} THROWS ${e.code ?? e.message}`);
    }
  };
  check('controlNameFromCa', () => pki.controlNameFromCa(set.ca));
  check('certKeyHash', () => pki.certKeyHash(set.client.cert));
  check('assertKeyMatchesCertificate', () =>
    pki.assertKeyMatchesCertificate(set.client.cert, set.client.key),
  );
  check('validateInstalledCertificate', () =>
    pki.validateInstalledCertificate({
      cert: set.client.cert,
      ca: set.ca,
      keyPem: set.client.key,
      uri: URI,
    }),
  );
  return results.every((r) => r.endsWith(' ok'))
    ? 'all ok'
    : results.filter((r) => !r.endsWith(' ok')).join('; ');
}

const settle = () => new Promise((r) => setTimeout(r, 50));
const derBytes = (pem) => Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64').length;

console.log(
  `Node ${process.version}, OpenSSL ${process.versions.openssl}, @noble/post-quantum for post-quantum keys`,
);

console.log("\n## mTLS with tug's server options, per algorithm (CA / leaves)\n");
console.log(
  '| CA / leaves | Handshake | Server identity | Bytes per handshake | ms per handshake | Leaf certificate | tug helpers |',
);
console.log('| --- | --- | --- | --- | --- | --- | --- |');
for (const [caAlg, leafAlg] of [
  ['ECDSA P-256', 'ECDSA P-256'],
  ['ECDSA P-384', 'ECDSA P-384'],
  ['Ed25519', 'Ed25519'],
  ['RSA-3072', 'RSA-3072'],
  ['ML-DSA-44', 'ML-DSA-44'],
  ['ML-DSA-65', 'ML-DSA-65'],
  ['ML-DSA-87', 'ML-DSA-87'],
  ['ML-DSA-87', 'ML-DSA-65'],
  ['SLH-DSA-SHA2-128s', 'ML-DSA-65'],
  ['SLH-DSA-SHA2-192s', 'ML-DSA-87'],
  ['SLH-DSA-SHA2-256s', 'ML-DSA-87'],
]) {
  const set = await credentials(caAlg, leafAlg);
  const row = await withServer(
    serverTlsOptions({ ...set.server, ca: set.ca }),
    async (port, verdicts) => {
      const first = await connect(port, { ca: set.ca, ...set.client });
      const rounds = 20;
      const started = performance.now();
      for (let i = 0; i < rounds; i++) await connect(port, { ca: set.ca, ...set.client });
      const ms = (performance.now() - started) / rounds;
      await settle();
      return { first, ms, verdict: verdicts[0] };
    },
  );
  const label = caAlg === leafAlg ? caAlg : `${caAlg} / ${leafAlg}`;
  const handshake =
    row.first.appData && row.verdict?.accepted
      ? 'ok'
      : (row.first.error ?? row.verdict?.error ?? 'failed');
  console.log(
    `| ${label} | ${handshake} | ${row.verdict?.identity ?? '-'} | ${row.first.bytes ?? '-'} | ${row.ms.toFixed(1)} | ${derBytes(set.server.cert)} B | ${helperResults(set)} |`,
  );
}

console.log('\n## Refusals with ML-DSA-65 (each must be refused)\n');
{
  const a = await credentials('ML-DSA-65', 'ML-DSA-65');
  const b = await credentials('ML-DSA-65', 'ML-DSA-65');
  await withServer(serverTlsOptions({ ...a.server, ca: a.ca }), async (port, verdicts) => {
    for (const [label, options] of [
      ['client trusts a different CA', { ca: b.ca, ...a.client }],
      ['client certificate from a different CA', { ca: a.ca, ...b.client }],
      ['no client certificate', { ca: a.ca }],
    ]) {
      verdicts.length = 0;
      const client = await connect(port, options);
      await settle();
      const server = verdicts[0]
        ? verdicts[0].accepted
          ? 'ACCEPTED'
          : `refused ${verdicts[0].error}`
        : 'never saw a certificate';
      console.log(
        `- ${label}: client ${client.appData ? 'GOT DATA' : `got no data (${client.error ?? 'closed'})`}, server ${server}`,
      );
    }
  });
}

console.log('\n## One control serving an ECDSA and an ML-DSA chain, trusting both CAs\n');
{
  const old = await credentials('ECDSA P-256', 'ECDSA P-256');
  const pq = await credentials('ML-DSA-65', 'ML-DSA-65');
  const options = {
    ...serverTlsOptions({ ...old.server, ca: old.ca }),
    cert: [old.server.cert, pq.server.cert],
    key: [old.server.key, pq.server.key],
    ca: [old.ca, pq.ca],
  };
  await withServer(options, async (port) => {
    for (const [label, opts] of [
      ['P-256 client on OpenSSL 3.5, trusts only the old CA', { ca: old.ca, ...old.client }],
      [
        'P-256 client offering only classical signature algorithms, as OpenSSL 3.0 does',
        {
          ca: old.ca,
          ...old.client,
          sigalgs: 'ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256:rsa_pkcs1_sha256',
        },
      ],
      ['P-256 client on OpenSSL 3.5, trusts both CAs', { ca: [old.ca, pq.ca], ...old.client }],
      ['ML-DSA-65 client, trusts both CAs', { ca: [old.ca, pq.ca], ...pq.client }],
    ]) {
      const r = await connect(port, opts);
      console.log(
        `- ${label}: ${r.appData ? `ok, server presented ${r.serverKey}` : `failed (${r.error})`}`,
      );
    }
  });
}

console.log('\n## What the runtime crypto API can do with an ML-DSA-65 key\n');
{
  const key = await newKey('ML-DSA-65');
  const step = (label, fn) => {
    try {
      const value = fn();
      console.log(`- ${label}: ok${value ? ` (${value})` : ''}`);
      return true;
    } catch (e) {
      console.log(`- ${label}: fails (${e.code ?? e.message.split('\n')[0]})`);
      return false;
    }
  };
  step("generateKeyPairSync('ml-dsa-65')", () => void crypto.generateKeyPairSync('ml-dsa-65'));
  let privateKey;
  step(
    'createPrivateKey from a seed-form PKCS#8 PEM',
    () => void (privateKey = crypto.createPrivateKey(key.keyPem)),
  );
  step('derive the SPKI', () =>
    Buffer.compare(
      crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }),
      Buffer.from(key.spki),
    ) === 0
      ? 'matches'
      : 'DIFFERS',
  );
  step(
    'crypto.sign(null, data, key)',
    () => void crypto.sign(null, Buffer.from('tbs'), privateKey),
  );
  await crypto.webcrypto.subtle
    .importKey(
      'pkcs8',
      privateKey.export({ type: 'pkcs8', format: 'der' }),
      { name: 'ML-DSA-65' },
      false,
      ['sign'],
    )
    .then(
      () => console.log('- WebCrypto importKey ML-DSA-65: ok'),
      (e) => console.log(`- WebCrypto importKey ML-DSA-65: fails (${e.name})`),
    );
}

console.log('\n## Pure-JS signing cost (@noble/post-quantum)\n');
for (const name of [
  'ML-DSA-65',
  'ML-DSA-87',
  'SLH-DSA-SHA2-128s',
  'SLH-DSA-SHA2-192s',
  'SLH-DSA-SHA2-256s',
]) {
  const key = await newKey(name);
  const message = crypto.randomBytes(600);
  const rounds = name.startsWith('SLH') ? 2 : 20;
  const started = performance.now();
  for (let i = 0; i < rounds; i++) await key.sign(message);
  console.log(`- ${name}: ${((performance.now() - started) / rounds).toFixed(1)} ms per signature`);
}

console.log('\n## Native signing (node:crypto KeyObject)\n');
let native = true;
try {
  crypto.generateKeyPairSync('ml-dsa-65');
} catch {
  native = false;
  console.log('- this runtime has no native ML-DSA (Node 24.6 adds it)');
}
if (native) {
  for (const type of [
    'ml-dsa-44',
    'ml-dsa-65',
    'ml-dsa-87',
    'slh-dsa-sha2-128s',
    'slh-dsa-sha2-192s',
    'slh-dsa-sha2-256s',
  ]) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync(type);
    const message = crypto.randomBytes(600);
    const rounds = type.startsWith('slh') ? 3 : 100;
    let signature;
    let started = performance.now();
    for (let i = 0; i < rounds; i++) signature = crypto.sign(null, message, privateKey);
    const signMs = (performance.now() - started) / rounds;
    started = performance.now();
    for (let i = 0; i < rounds; i++) crypto.verify(null, message, publicKey, signature);
    const verifyMs = (performance.now() - started) / rounds;
    console.log(
      `- ${type}: sign ${signMs.toFixed(2)} ms, verify ${verifyMs.toFixed(2)} ms, signature ${signature.length} B`,
    );
  }

  console.log(
    "\n## tug's path: WebCrypto keys, @peculiar/x509 certificates and CSRs, mutual TLS\n",
  );
  const webKeys = (name) => crypto.webcrypto.subtle.generateKey({ name }, true, ['sign', 'verify']);
  for (const [caAlg, leafAlg] of [
    ['ML-DSA-87', 'ML-DSA-87'],
    ['ML-DSA-87', 'ML-DSA-65'],
    ['SLH-DSA-SHA2-192s', 'ML-DSA-87'],
  ]) {
    try {
      const ca = await webKeys(caAlg);
      const now = Date.now();
      const caCert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: '01',
        name: 'CN=Lab CA',
        notBefore: new Date(now - pki.BACKDATE_MS),
        notAfter: new Date(now + 86_400_000),
        signingAlgorithm: { name: caAlg },
        keys: ca,
        extensions: [
          new x509.BasicConstraintsExtension(true, 0, true),
          new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true),
        ],
      });
      const leaf = async (kind) => {
        const keys = await webKeys(leafAlg);
        const csr = await x509.Pkcs10CertificateRequestGenerator.create({
          name: 'CN=tug',
          keys,
          signingAlgorithm: { name: leafAlg },
        });
        const csrVerified = await new x509.Pkcs10CertificateRequest(csr.toString('pem')).verify();
        const cert = await x509.X509CertificateGenerator.create({
          serialNumber: `0${crypto.randomBytes(15).toString('hex')}`,
          subject: kind === 'server' ? 'CN=tug-control' : 'CN=tug-client',
          issuer: caCert.subject,
          notBefore: new Date(now - pki.BACKDATE_MS),
          notAfter: new Date(now + 86_400_000),
          signingAlgorithm: { name: caAlg },
          publicKey: keys.publicKey,
          signingKey: ca.privateKey,
          extensions: [
            new x509.BasicConstraintsExtension(false, undefined, true),
            new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
            new x509.ExtendedKeyUsageExtension(
              [
                kind === 'server'
                  ? x509.ExtendedKeyUsage.serverAuth
                  : x509.ExtendedKeyUsage.clientAuth,
              ],
              true,
            ),
            new x509.SubjectAlternativeNameExtension(
              kind === 'server'
                ? [{ type: 'dns', value: CONTROL_NAME }]
                : [{ type: 'url', value: URI }],
              false,
            ),
          ],
        });
        return {
          csrVerified,
          cert: cert.toString('pem'),
          key: toPem(
            await crypto.webcrypto.subtle.exportKey('pkcs8', keys.privateKey),
            'PRIVATE KEY',
          ),
        };
      };
      const server = await leaf('server');
      const client = await leaf('client');
      const ca509 = caCert.toString('pem');
      const result = await withServer(
        serverTlsOptions({ ...server, ca: ca509 }),
        async (port, verdicts) => {
          const r = await connect(port, { ca: ca509, ...client });
          await settle();
          return { ...r, identity: verdicts.find((v) => v.accepted)?.identity };
        },
      );
      console.log(
        `- ${caAlg} CA / ${leafAlg} leaves: CSR verify ${server.csrVerified && client.csrVerified ? 'ok' : 'FAILED'}, mutual TLS ${result.appData ? `ok, identity ${result.identity}, group ${result.group}` : `failed (${result.error})`}`,
      );
    } catch (e) {
      console.log(`- ${caAlg} CA / ${leafAlg} leaves: fails (${e.name}: ${e.message})`);
    }
  }
}
