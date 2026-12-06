import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startMtlsControl } from '../../tests/helpers.ts';
import { createTransport } from '../transport.ts';
import {
  Pki,
  certificateAlgorithm,
  createCsr,
  decodeCredential,
  generateKeyPair,
  keyAlgorithm,
} from '../pki.ts';
import type { Credential, SignatureAlgorithm } from '../pki.ts';
import { rekeyCertificate } from '../agent/credential.ts';
import type { AgentDocument } from '../agent/credential.ts';
import type {
  CaStatus,
  EnrollmentCredentialResponse,
  IdentityResponse,
  RekeyResponse,
  WorkResponse,
} from '../protocol.ts';

/** One request with a fresh connection, so each call presents `credential` in its own handshake. */
async function call<T>(
  credential: Credential,
  url: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const transport = createTransport(credential, url);
  try {
    const res = await transport.http(`${transport.base}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as T };
  } finally {
    void transport.close();
  }
}

/** A control whose CA predates 5.0 (ECDSA P-256), with one node added the way `tug node add` does. */
async function legacyControl(t: test.TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-ca-rotation-'));
  await Pki.load(path.join(dir, 'pki'), true, { algorithm: 'ecdsa-p256' });
  const control = await startMtlsControl(dir);
  t.after(async () => {
    await control.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const node = await addNode(control.root, control.url, 'n1', 'ecdsa-p256');
  return { dir, control, node };
}

async function addNode(
  root: Credential,
  url: string,
  name: string,
  algorithm: SignatureAlgorithm,
): Promise<AgentDocument> {
  const keys = await generateKeyPair(algorithm);
  const added = await call<IdentityResponse>(root, url, `/api/v1/nodes/${name}/identity`, {
    csr: await createCsr(keys.privateKeyPem),
    mode: 'create',
  });
  assert.equal(added.status, 200, `node ${name} is added: ${JSON.stringify(added.body)}`);
  return {
    v: 1,
    url: added.body.url,
    ca: added.body.ca,
    cert: added.body.certificate,
    key: keys.privateKeyPem,
    nodeId: added.body.node.id,
    nodeName: name,
  };
}

test('a fresh control creates an ML-DSA-87 CA and signs ML-DSA-87 leaves', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-ca-fresh-'));
  const control = await startMtlsControl(dir);
  t.after(async () => {
    await control.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  assert.equal(certificateAlgorithm(control.root.ca), 'ml-dsa-87', 'a new CA uses ML-DSA-87');
  assert.equal(
    certificateAlgorithm(control.root.cert),
    'ml-dsa-87',
    'the root credential key follows its CA',
  );
  const status = await call<CaStatus>(control.root, control.url, '/api/v1/ca');
  assert.deepEqual(
    [status.body.current.algorithm, status.body.legacy],
    ['ml-dsa-87', null],
    'GET /api/v1/ca reports the ML-DSA-87 CA and no rotation',
  );
  const p256 = await generateKeyPair('ecdsa-p256');
  const refused = await call<{ error: string }>(
    control.root,
    control.url,
    '/api/v1/nodes/n1/identity',
    {
      csr: await createCsr(p256.privateKeyPem),
      mode: 'create',
    },
  );
  assert.equal(refused.status, 400, 'an ML-DSA-87 CA refuses to certify a P-256 node key');
  assert.match(refused.body.error, /must be ML-DSA-87/, 'the refusal names the algorithm');
});

test('a P-256 control keeps working and rotates to ML-DSA-87 without cutting anyone off', async (t) => {
  const { dir, control, node } = await legacyControl(t);
  const { root, url } = control;
  assert.equal(certificateAlgorithm(root.ca), 'ecdsa-p256', 'the pre-5.0 CA is P-256');
  const before = await call<WorkResponse>(node, url, '/agent/v1/work');
  assert.equal(before.status, 200, 'a node on a P-256 CA polls as before');
  assert.equal(before.body.rekey, undefined, 'outside a rotation no node is asked to rekey');

  const rotated = await call<CaStatus>(root, url, '/api/v1/ca/rotate', {});
  assert.equal(rotated.status, 200, `the rotation starts: ${JSON.stringify(rotated.body)}`);
  assert.equal(rotated.body.current.algorithm, 'ml-dsa-87', 'the new CA defaults to ML-DSA-87');
  assert.equal(rotated.body.legacy?.algorithm, 'ecdsa-p256', 'the P-256 CA becomes the legacy CA');
  assert.deepEqual(
    rotated.body.pending,
    { nodes: ['n1'], credentials: ['root'] },
    'everything certified before the rotation is listed as still on the legacy CA',
  );
  assert.equal(
    (await call(root, url, '/api/v1/ca/rotate', {})).status,
    409,
    'a second rotation is refused while one is in progress',
  );

  // Clients that pin the legacy CA ask for its control name and get its chain; nobody is cut off.
  const work = await call<WorkResponse>(node, url, '/agent/v1/work');
  assert.equal(work.status, 200, 'a node on the legacy CA still reaches control');
  assert.deepEqual(work.body.rekey, { algorithm: 'ml-dsa-87' }, 'the node is asked to rekey');
  const renewed = await call<{ certificate: string }>(node, url, '/agent/v1/renew', {
    csr: await createCsr(node.key),
  });
  assert.equal(renewed.status, 200, 'a node that has not rekeyed yet still renews');
  assert.ok(
    new crypto.X509Certificate(renewed.body.certificate).verify(
      new crypto.X509Certificate(node.ca).publicKey,
    ),
    'the renewal is signed by the legacy CA the node pins',
  );

  // The agent's rekey: a new ML-DSA-87 key, certified by the new CA, promoted on its first connection.
  const stateDir = path.join(dir, 'agent-state');
  await fs.mkdir(stateDir);
  const rekeyed = await rekeyCertificate(stateDir, node, 'ml-dsa-87', async (csr) => {
    const res = await call<RekeyResponse>(node, url, '/agent/v1/rekey', { csr });
    assert.equal(res.status, 200, `the rekey is certified: ${JSON.stringify(res.body)}`);
    return res.body;
  });
  assert.equal(certificateAlgorithm(rekeyed.ca), 'ml-dsa-87', 'the node now pins the new CA');
  assert.equal(keyAlgorithm(rekeyed.key), 'ml-dsa-87', 'and holds an ML-DSA-87 key');
  assert.equal(
    (await call<WorkResponse>(node, url, '/agent/v1/work')).status,
    200,
    'until the new key connects, the old one keeps working, so a crash mid-rekey cannot lock the node out',
  );
  const after = await call<WorkResponse>(rekeyed, url, '/agent/v1/work');
  assert.equal(after.status, 200, 'the rekeyed node reaches control on the new CA');
  assert.equal(after.body.rekey, undefined, 'and is no longer asked to rekey');
  await assert.rejects(
    call(node, url, '/agent/v1/work'),
    'once the new key has connected, the old key is refused',
  );

  // The operator moves its own credential.
  const moved = await call<{ name: string; credential: string }>(
    root,
    url,
    '/api/v1/credentials/rotate',
    {},
  );
  assert.equal(moved.status, 200, `the root credential rotates: ${JSON.stringify(moved.body)}`);
  const newRoot = decodeCredential(moved.body.credential);
  assert.equal(
    certificateAlgorithm(newRoot.ca),
    'ml-dsa-87',
    'the rotated credential pins the new CA',
  );
  const status = await call<CaStatus>(newRoot, url, '/api/v1/ca');
  assert.equal(status.status, 200, 'the rotated credential works');
  assert.deepEqual(
    status.body.pending,
    { nodes: [], credentials: [] },
    'nothing is left on the legacy CA',
  );
  await assert.rejects(call(root, url, '/api/v1/ca'), 'the old root credential stops working');

  const finished = await call<CaStatus>(newRoot, url, '/api/v1/ca/finish', {});
  assert.equal(finished.status, 200, `the rotation finishes: ${JSON.stringify(finished.body)}`);
  assert.equal(finished.body.legacy, null, 'the legacy CA is gone');
  await assert.rejects(
    fs.access(path.join(dir, 'pki', 'legacy-ca.key')),
    'the legacy CA key is deleted from disk',
  );
  await assert.rejects(
    fs.access(path.join(dir, 'pki', 'server-legacy.json')),
    'the server certificate from the legacy CA is deleted',
  );
  assert.equal(
    (await call<WorkResponse>(rekeyed, url, '/agent/v1/work')).status,
    200,
    'the moved node keeps working after the rotation finishes',
  );
  const reloaded = await Pki.load(path.join(dir, 'pki'), false);
  assert.equal(reloaded.algorithm, 'ml-dsa-87', 'the rotated CA is what control loads on restart');
});

test('finishing a rotation is refused while principals depend on the legacy CA, and --force cuts them off', async (t) => {
  const { control, node } = await legacyControl(t);
  const { root, url } = control;
  assert.equal(
    (await call(root, url, '/api/v1/ca/finish', {})).status,
    409,
    'nothing to finish yet',
  );
  assert.equal((await call(root, url, '/api/v1/ca/rotate', {})).status, 200, 'the rotation starts');
  const refused = await call<{ error: string; pending: CaStatus['pending'] }>(
    root,
    url,
    '/api/v1/ca/finish',
    {},
  );
  assert.equal(refused.status, 409, 'finishing with principals on the legacy CA is refused');
  assert.match(refused.body.error, /node n1, credential root/, 'the refusal names who is left');
  // A credential created now comes from the new CA, so it survives the forced finish.
  const created = await call<{ credential: string }>(root, url, '/api/v1/credentials', {
    name: 'ops',
    role: 'admin',
  });
  const ops = decodeCredential(created.body.credential);
  assert.equal(
    certificateAlgorithm(ops.ca),
    'ml-dsa-87',
    'a credential created mid-rotation pins the new CA',
  );
  const forced = await call<CaStatus>(ops, url, '/api/v1/ca/finish', { force: true });
  assert.equal(forced.status, 200, '--force drops the legacy CA anyway');
  await assert.rejects(
    call(root, url, '/api/v1/ca'),
    'a credential left on the legacy CA is cut off',
  );
  await assert.rejects(
    call(node, url, '/agent/v1/work'),
    'a node left on the legacy CA is cut off',
  );
});

test('a join key minted before a rotation still enrolls its node, which is then asked to rekey', async (t) => {
  const { control } = await legacyControl(t);
  const { root, url } = control;
  const minted = await call<EnrollmentCredentialResponse>(
    root,
    url,
    '/api/v1/nodes/enrollment-credential',
    { name: 'late' },
  );
  assert.equal(minted.status, 200, 'a join key is minted on the P-256 CA');
  assert.equal((await call(root, url, '/api/v1/ca/rotate', {})).status, 200, 'the rotation starts');
  const bootstrap = minted.body.credential as Credential;
  // The agent makes its key for the CA its join key pins.
  const keys = await generateKeyPair(certificateAlgorithm(bootstrap.ca));
  const enrolled = await call<IdentityResponse>(bootstrap, url, '/agent/v1/enroll', {
    csr: await createCsr(keys.privateKeyPem),
  });
  assert.equal(enrolled.status, 200, `the node enrolls: ${JSON.stringify(enrolled.body)}`);
  assert.equal(
    enrolled.body.ca,
    bootstrap.ca,
    'its certificate comes from the CA the join key pins',
  );
  const node: Credential = {
    v: 1,
    url: enrolled.body.url,
    ca: enrolled.body.ca,
    cert: enrolled.body.certificate,
    key: keys.privateKeyPem,
  };
  const work = await call<WorkResponse>(node, url, '/agent/v1/work');
  assert.deepEqual(work.body.rekey, { algorithm: 'ml-dsa-87' }, 'and it is asked to rekey');
});
