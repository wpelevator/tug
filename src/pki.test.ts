import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import {
  Pki,
  BACKDATE_MS,
  CsrError,
  RuntimeSupportError,
  algorithmOfKey,
  explainKeyError,
  certificateAlgorithm,
  keyAlgorithm,
  HYBRID_KEY_EXCHANGE,
  certKeyHash,
  clientTlsOptions,
  controlNameFromCa,
  createCsr,
  decodeCredential,
  encodeCredential,
  generateKeyPair,
  identityUri,
  parseIdentityUri,
  peerIdentity,
  probeKeyExchange,
  serverNames,
  supportsHybridKeyExchange,
  tlsPort,
  validateInstalledCertificate,
  verifyCsr,
  writeFileDurable,
} from './pki.ts';
import { serverTlsOptions } from './control/tls-server.ts';
import { until } from '../tests/wait.ts';

async function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'tug-pki-'));
}

test('CA is created once, reloaded, and fails closed when material is missing or corrupt', async () => {
  const dir = await tmp();
  const first = await Pki.load(dir, true);
  const again = await Pki.load(dir, false);
  assert.equal(again.caFingerprint, first.caFingerprint, 'reloading must keep the same CA');
  assert.equal(
    (await fs.stat(path.join(dir, 'ca.key'))).mode & 0o777,
    0o600,
    'ca.key must be 0600',
  );
  await fs.rm(path.join(dir, 'ca.crt'));
  await assert.rejects(
    Pki.load(dir, true),
    /incomplete CA/,
    'a half-present CA must not be recreated',
  );
  const empty = await tmp();
  await assert.rejects(
    Pki.load(empty, false),
    /CA is missing/,
    'existing state without a CA must fail closed',
  );
  await fs.writeFile(path.join(empty, 'ca.key'), 'junk');
  await fs.writeFile(path.join(empty, 'ca.crt'), 'junk');
  await assert.rejects(Pki.load(empty, true), /corrupt CA/, 'corrupt CA material must fail closed');
});

test('CSR signing assigns the profile and ignores requester-supplied fields', async () => {
  const pki = await Pki.load(await tmp(), true);
  const keys = await generateKeyPair();
  const csr = await createCsr(keys.privateKeyPem);
  const uri = identityUri('node', 'n1');
  const signed = await pki.signClientCsr(csr, uri, 90 * 86_400_000);
  const cert = new crypto.X509Certificate(signed.cert);
  assert.equal(cert.ca, false, 'leaf certificates must not be CAs');
  assert.equal(cert.subjectAltName, `URI:${uri}`, 'the SAN must be exactly the assigned identity');
  assert.deepEqual(
    cert.keyUsage,
    ['1.3.6.1.5.5.7.3.2'],
    'client certificates carry only clientAuth',
  );
  assert.ok(
    cert.verify(new crypto.X509Certificate(pki.caPem).publicKey),
    'the leaf must chain to the CA',
  );
  assert.ok(
    Date.parse(cert.validFrom) <= Date.now() - BACKDATE_MS + 5_000,
    'notBefore must be back-dated five minutes',
  );
  assert.equal(
    signed.keyHash,
    certKeyHash(signed.cert),
    'key hash must be the certificate key hash',
  );
  const other = await pki.signClientCsr(csr, uri, 1000);
  assert.notEqual(other.cert, signed.cert, 'serials must be unique per certificate');
  assert.equal(other.keyHash, signed.keyHash, 'several certificates share one key hash');
  validateInstalledCertificate({
    cert: signed.cert,
    ca: pki.caPem,
    keyPem: keys.privateKeyPem,
    uri,
  });
  assert.throws(
    () =>
      validateInstalledCertificate({
        cert: signed.cert,
        ca: pki.caPem,
        keyPem: keys.privateKeyPem,
        uri: identityUri('node', 'n2'),
      }),
    /does not name/,
    'a certificate for another node must be rejected at install',
  );
  const capped = await pki.signClientCsr(csr, uri, 10_000 * 86_400_000);
  assert.ok(
    new Date(new crypto.X509Certificate(capped.cert).validTo) <= pki.caNotAfter,
    'validity is capped by the CA',
  );
});

test('CSR verification rejects bad signatures and unsupported keys', async () => {
  const keys = await generateKeyPair();
  const csr = await createCsr(keys.privateKeyPem);
  const tampered = Buffer.from(csr.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  tampered[tampered.length - 3] ^= 0xff;
  const bad = `-----BEGIN CERTIFICATE REQUEST-----\n${tampered.toString('base64')}\n-----END CERTIFICATE REQUEST-----\n`;
  await assert.rejects(verifyCsr(bad, 'ml-dsa-65'), /./, 'a tampered CSR must be rejected');
  await assert.rejects(verifyCsr('nope', 'ml-dsa-65'), /valid PKCS#10/, 'garbage is not a CSR');
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyFile = path.join(await tmp(), 'rsa.key');
  await fs.writeFile(keyFile, rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const rsaCsr = execFileSync('openssl', [
    'req',
    '-new',
    '-key',
    keyFile,
    '-subj',
    '/CN=x',
  ]).toString();
  await assert.rejects(
    verifyCsr(rsaCsr, 'ml-dsa-65'),
    /must be ML-DSA-65/,
    'an RSA key must be rejected for an ML-DSA-65 CA',
  );
  const p256 = await createCsr((await generateKeyPair('ecdsa-p256')).privateKeyPem);
  await assert.rejects(
    verifyCsr(p256, 'ml-dsa-65'),
    /must be ML-DSA-65/,
    'a P-256 key must be rejected for an ML-DSA-65 CA',
  );
  await assert.rejects(
    verifyCsr(csr, 'ecdsa-p256'),
    /must be ECDSA P-256/,
    'an ML-DSA-65 key must be rejected for a P-256 CA',
  );
  assert.ok(
    (await verifyCsr(p256, 'ecdsa-p256')).keyHash,
    'a P-256 key is accepted for a P-256 CA',
  );
});

test('credentials round-trip and reject mismatched keys', async () => {
  const pki = await Pki.load(await tmp(), true);
  const { credential } = await pki.issueClient(
    identityUri('operator', 'o1'),
    86_400_000,
    'https://control.example:8443',
  );
  assert.deepEqual(
    decodeCredential(encodeCredential(credential)),
    credential,
    'base64url round trip',
  );
  const other = await generateKeyPair();
  assert.throws(
    () => decodeCredential(JSON.stringify({ ...credential, key: other.privateKeyPem })),
    /does not match/,
  );
  assert.throws(
    () => decodeCredential(JSON.stringify({ ...credential, url: 'http://x:1' })),
    /https origin/,
  );
  assert.deepEqual(parseIdentityUri('tug:enroll:abc'), { klass: 'enroll', id: 'abc' });
  assert.equal(parseIdentityUri('tug:root:abc'), null, 'unknown classes are not identities');
});

test('durable writes replace the file and leave no temporary files', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'agent.json');
  await writeFileDurable(file, 'one');
  await writeFileDurable(file, 'two');
  assert.equal(await fs.readFile(file, 'utf8'), 'two');
  assert.deepEqual(await fs.readdir(dir), ['agent.json'], 'temporary files must be cleaned up');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600, 'credential files must be 0600');
});

async function mtlsServer(pki: Pki, names = serverNames('https://localhost:8443')) {
  const server = await pki.issueServer(names);
  const seen: { identity: ReturnType<typeof peerIdentity>; reused: boolean }[] = [];
  const srv = https.createServer(
    serverTlsOptions({ cert: server.cert, key: server.key, ca: pki.caPem }),
    (req, res) => {
      res.end('ok');
    },
  );
  srv.on('secureConnection', (socket) =>
    seen.push({ identity: peerIdentity(socket), reused: socket.isSessionReused() }),
  );
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: (srv.address() as AddressInfo).port, seen };
}
const connect = (options: tls.ConnectionOptions & { port: number }) =>
  new Promise<tls.TLSSocket>((resolve, reject) => {
    const s = tls.connect({ host: '127.0.0.1', ...options }, () => resolve(s));
    s.on('error', reject);
  });

test('mTLS: a CA-signed client connects; missing, foreign-CA and plain clients fail', async () => {
  const pki = await Pki.load(await tmp(), true);
  const { srv, port, seen } = await mtlsServer(pki);
  try {
    const client = await pki.issueClient(
      identityUri('operator', 'o1'),
      86_400_000,
      'https://localhost:8443',
    );
    const ok = await connect({ port, ...clientTlsOptions(client.credential) });
    await until(() => seen.length > 0, 'the server to see the connection');
    ok.destroy();
    assert.equal(
      seen[0].identity?.uri,
      'tug:operator:o1',
      'the server must read the identity from the certificate',
    );
    assert.equal(
      seen[0].identity?.keyHash,
      client.keyHash,
      'the server must derive the key hash of the presented key',
    );

    const bare = tls.connect({ host: '127.0.0.1', port, ca: pki.caPem, servername: 'localhost' });
    await new Promise((resolve) => {
      bare.on('error', resolve);
      bare.on('close', resolve);
      bare.on('secureConnect', () => bare.write('GET / HTTP/1.1\r\n\r\n'));
    });
    const foreign = await Pki.load(await tmp(), true);
    const alien = await foreign.issueClient(
      identityUri('operator', 'o1'),
      86_400_000,
      'https://localhost:8443',
    );
    await assert.rejects(
      async () => {
        const s = await connect({
          port,
          ...clientTlsOptions({ ...alien.credential, ca: pki.caPem }),
        });
        s.write('x');
        await new Promise((resolve, reject) => {
          s.on('error', reject);
          s.on('close', () => reject(new Error('closed')));
        });
      },
      /handshake|closed|certificate|ECONN|alert/i,
      'a certificate from another CA must fail the handshake',
    );
    assert.equal(seen.length, 1, 'failed handshakes must never reach the connection gate');
  } finally {
    srv.close();
  }
});

test('mTLS: session resumption is refused so every connection presents its certificate', async () => {
  const pki = await Pki.load(await tmp(), true);
  const { srv, port, seen } = await mtlsServer(pki);
  try {
    const client = await pki.issueClient(
      identityUri('node', 'n1'),
      86_400_000,
      'https://localhost:8443',
    );
    const options = { port, ...clientTlsOptions(client.credential) };
    const first = await connect(options);
    await until(() => seen.length > 0, 'the server to see the first connection');
    const session = first.getSession();
    first.destroy();
    assert.equal(seen.length, 1, 'the first connection must reach the gate');
    const second = await connect({ ...options, session });
    assert.equal(second.isSessionReused(), false, 'the client must not manage to resume');
    await until(() => seen.length > 1, 'the server to see the second connection');
    second.destroy();
    assert.ok(
      seen.every((s) => !s.reused),
      'the server must never see a reused session',
    );
  } finally {
    srv.close();
  }
});

test('mTLS: control and its clients negotiate hybrid post-quantum key exchange by default', async () => {
  assert.equal(
    supportsHybridKeyExchange(),
    true,
    `every runtime engines.node allows must offer ${HYBRID_KEY_EXCHANGE} (OpenSSL ${process.versions.openssl})`,
  );
  const pki = await Pki.load(await tmp(), true);
  const server = await pki.issueServer(serverNames('https://localhost:8443'));
  const { credential } = await pki.issueClient(
    identityUri('operator', 'o1'),
    86_400_000,
    'https://localhost:8443',
  );
  const negotiate = async (serverCurve?: string) => {
    const srv = tls.createServer(
      {
        ...serverTlsOptions({ cert: server.cert, key: server.key, ca: pki.caPem }),
        ...(serverCurve && { ecdhCurve: serverCurve }),
      },
      (socket) => socket.end(),
    );
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      return await probeKeyExchange(
        credential,
        `https://127.0.0.1:${(srv.address() as AddressInfo).port}`,
      );
    } finally {
      srv.close();
    }
  };
  assert.equal(
    await negotiate(),
    HYBRID_KEY_EXCHANGE,
    'serverTlsOptions and clientTlsOptions must negotiate the hybrid group without any group setting',
  );
  assert.equal(
    await negotiate('X25519'),
    'X25519',
    'the probe must report a classical group when control offers only that, so doctor can fail it',
  );
});

test('mTLS: clients verify the generated control name, so the address in a credential never matters', async () => {
  const pki = await Pki.load(await tmp(), true);
  assert.match(
    pki.controlName,
    /^control-[0-9a-f]{12}\.tug$/,
    'the name is generated from the CA key',
  );
  assert.equal(
    controlNameFromCa(pki.caPem),
    pki.controlName,
    'clients recompute the same name from the CA',
  );
  const { srv, port } = await mtlsServer(pki, serverNames('https://old-address.example:8443'));
  try {
    const client = await pki.issueClient(
      identityUri('operator', 'o1'),
      86_400_000,
      'https://old-address.example:8443',
    );
    (await connect({ port, ...clientTlsOptions(client.credential) })).destroy();
    (
      await connect({
        port,
        ...clientTlsOptions({ ...client.credential, url: 'https://moved.example:9443' }),
      })
    ).destroy();
  } finally {
    srv.close();
  }
});

test('mTLS: a server certificate without the control name is refused, even for the right address', async () => {
  const pki = await Pki.load(await tmp(), true);
  const keys = await generateKeyPair();
  const impostor = await pki.signLeaf({
    publicKey: keys.publicKey,
    kind: 'server',
    names: { dns: ['localhost'], ip: ['127.0.0.1'] },
    lifetimeMs: 86_400_000,
  });
  const srv = https.createServer(
    serverTlsOptions({ cert: impostor.cert, key: keys.privateKeyPem, ca: pki.caPem }),
    (_req, res) => res.end('ok'),
  );
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const client = await pki.issueClient(
      identityUri('operator', 'o1'),
      86_400_000,
      'https://localhost:1',
    );
    await assert.rejects(
      connect({
        port: (srv.address() as AddressInfo).port,
        ...clientTlsOptions(client.credential),
      }),
      /./,
      'a certificate that does not carry the control name must fail verification',
    );
  } finally {
    srv.close();
  }
});

test('IP public URLs get IP SANs and verify without SNI', async () => {
  const pki = await Pki.load(await tmp(), true);
  const { srv, port } = await mtlsServer(
    pki,
    serverNames('https://127.0.0.1:8443', ['control.internal']),
  );
  try {
    const client = await pki.issueClient(
      identityUri('operator', 'o1'),
      86_400_000,
      'https://127.0.0.1:8443',
    );
    (await connect({ port, ...clientTlsOptions(client.credential) })).destroy();
  } finally {
    srv.close();
  }
});

test('the JSON that credential create prints is accepted as a credential, and a bare document still is', async () => {
  const pki = await Pki.load(await tmp(), true);
  const { credential } = await pki.issueClient(
    identityUri('operator', 'o1'),
    86_400_000,
    'https://control.example:8443',
  );
  const printed = JSON.stringify(
    {
      name: 'ci',
      role: 'deploy',
      expiresAt: '2027-01-01T00:00:00Z',
      credential: encodeCredential(credential),
    },
    null,
    2,
  );
  assert.deepEqual(
    decodeCredential(printed),
    credential,
    'the whole credential create output works as TUG_CREDENTIAL',
  );
  assert.deepEqual(
    decodeCredential(JSON.stringify(credential)),
    credential,
    'a credential document is unchanged',
  );
  assert.throws(
    () => decodeCredential(JSON.stringify({ name: 'ci', credential: 'not-a-credential' })),
    /credential is not valid JSON or base64url-encoded JSON/,
    'a wrapper around a bad token still fails with the usual message',
  );
});

test('a new CA is ML-DSA-65, and an existing P-256 CA keeps signing with P-256', async () => {
  const fresh = await Pki.load(await tmp(), true);
  assert.equal(fresh.algorithm, 'ml-dsa-65', 'a new installation creates an ML-DSA-65 CA');

  const dir = await tmp();
  await Pki.load(dir, true, { algorithm: 'ecdsa-p256' });
  const reloaded = await Pki.load(dir, true);
  assert.equal(
    reloaded.algorithm,
    'ecdsa-p256',
    'loading a P-256 CA from before 5.0 keeps it, even where a new CA would be ML-DSA-65',
  );
  const server = await reloaded.issueServer({ dns: ['control.example'], ip: [] });
  assert.equal(keyAlgorithm(server.key), 'ecdsa-p256', 'the server key follows the CA');
  const node = await generateKeyPair('ml-dsa-65');
  await assert.rejects(
    reloaded.signClientCsr(await createCsr(node.privateKeyPem), identityUri('node', 'n1'), 60_000),
    (e: unknown) =>
      e instanceof CsrError && /csr key must be ECDSA P-256/.test(e.message) && e.status === 400,
    'a P-256 control refuses an ML-DSA-65 CSR as a client error that names the algorithm it needs',
  );
});

test('a pki directory written by tug 4.1.0 loads as a P-256 CA and signs P-256 certificates', async () => {
  // tests/fixtures/pki/v4.1.0 was written by Pki.load(dir, true) at the 4.1.0 release commit (3a38a40).
  const dir = await tmp();
  for (const file of ['ca.key', 'ca.crt'])
    await fs.copyFile(
      new URL(`../tests/fixtures/pki/v4.1.0/${file}`, import.meta.url),
      path.join(dir, file),
    );
  const pki = await Pki.load(dir, false);
  assert.equal(pki.algorithm, 'ecdsa-p256', 'the 4.1.0 CA reads as ECDSA P-256');
  const node = await generateKeyPair('ecdsa-p256');
  const signed = await pki.signClientCsr(
    await createCsr(node.privateKeyPem),
    identityUri('node', 'n1'),
    60_000,
  );
  assert.doesNotThrow(
    () =>
      validateInstalledCertificate({
        cert: signed.cert,
        ca: pki.caPem,
        keyPem: node.privateKeyPem,
        uri: identityUri('node', 'n1'),
      }),
    'a certificate the 4.1.0 CA signs under 5.0 validates against that CA',
  );
  assert.equal(
    (await fs.readdir(dir)).sort().join(','),
    'ca.crt,ca.key',
    'loading an existing CA writes nothing new to the pki directory',
  );
});

test('a runtime without ML-DSA gets a plain remedy where key material is read, and other errors stay as they are', () => {
  const opensslError = Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), {
    code: 'ERR_OSSL_UNSUPPORTED',
  });
  const explained = explainKeyError(opensslError, false);
  assert.ok(
    explained instanceof RuntimeSupportError,
    'an unsupported runtime gets its own error type',
  );
  assert.match(
    (explained as Error).message,
    /^this runtime \(Node\.js .+, OpenSSL .+\) cannot use the ML-DSA keys and certificates of control's CA; run tug on Node\.js 24\.19 or newer from nodejs\.org/,
    'the message names the runtime and the remedy',
  );
  assert.equal((explained as Error).cause, opensslError, 'the OpenSSL error is kept as the cause');
  assert.equal(
    explainKeyError(opensslError, true),
    opensslError,
    'on a runtime with ML-DSA, a key error is a real key error and is not reworded',
  );
  assert.throws(
    () => algorithmOfKey({ asymmetricKeyType: undefined, asymmetricKeyDetails: {} }, () => false),
    RuntimeSupportError,
    'Node 22 on OpenSSL 3.5 parses an ML-DSA key without naming its type, which is a runtime limit',
  );
  assert.throws(
    () => algorithmOfKey({ asymmetricKeyType: 'rsa', asymmetricKeyDetails: {} }, () => false),
    /unsupported key type rsa; tug uses ML-DSA-65 or ECDSA P-256/,
    'a key type tug never uses is refused as such, whatever the runtime',
  );
});

test('a credential can be decoded without its key check, for a runtime that cannot read the key until it connects', async () => {
  const pki = await Pki.load(await tmp(), true);
  const { credential } = await pki.issueClient(
    identityUri('operator', 'o1'),
    60_000,
    'https://c.example',
  );
  const mismatched = encodeCredential({
    ...credential,
    key: (await generateKeyPair()).privateKeyPem,
  });
  assert.throws(
    () => decodeCredential(mismatched),
    /certificate does not match the private key/,
    'the key check runs by default',
  );
  assert.equal(
    decodeCredential(mismatched, { verifyKey: false }).url,
    'https://c.example',
    'verifyKey: false still checks the shape and returns the credential',
  );
  assert.throws(
    () => clientTlsOptions(decodeCredential(mismatched, { verifyKey: false })),
    /certificate does not match the private key/,
    'connecting runs the key check that decoding skipped',
  );
  const usable = { ...credential };
  clientTlsOptions(usable);
  usable.key = (await generateKeyPair()).privateKeyPem;
  assert.doesNotThrow(
    () => clientTlsOptions(usable),
    'a credential that passed once is not read again on later connections in the same process',
  );
});

test('keys and CSRs work with both algorithms and the algorithm is read from the material', async () => {
  for (const algorithm of ['ml-dsa-65', 'ecdsa-p256'] as const) {
    const keys = await generateKeyPair(algorithm);
    assert.equal(
      keyAlgorithm(keys.privateKeyPem),
      algorithm,
      `a ${algorithm} key reads as ${algorithm}`,
    );
    const csr = await createCsr(keys.privateKeyPem);
    assert.ok(
      (await verifyCsr(csr, algorithm)).keyHash,
      `a ${algorithm} CSR verifies for a ${algorithm} CA`,
    );
    const pki = await Pki.load(await tmp(), true, { algorithm });
    assert.equal(
      certificateAlgorithm(pki.caPem),
      algorithm,
      `a ${algorithm} CA certificate reads as ${algorithm}`,
    );
    const issued = await pki.issueClient(
      identityUri('operator', 'o1'),
      60_000,
      'https://c.example',
    );
    assert.equal(keyAlgorithm(issued.credential.key), algorithm, 'issued keys follow the CA');
  }
});

test('the TLS probes dial the port the control URL names, and 443 when it names none', () => {
  assert.equal(
    tlsPort(new URL('https://control.example.com:8443')),
    8443,
    'an explicit port is used',
  );
  assert.equal(
    tlsPort(new URL('https://control.example.com')),
    443,
    'a URL without a port means 443, like every other HTTPS client',
  );
  assert.equal(
    tlsPort(new URL('https://control.example.com:443')),
    443,
    'a URL that names 443 has an empty port and still dials 443',
  );
});
