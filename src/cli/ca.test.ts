import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startMtlsControl } from '../../tests/helpers.ts';
import { execCli } from '../../tests/cli-inprocess.ts';
import { Pki, certificateAlgorithm, decodeCredential } from '../pki.ts';

test('tug control ca rotates a P-256 control to ML-DSA-87 and tug credential rotate moves the CLI credential', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-cli-ca-'));
  await Pki.load(path.join(dir, 'pki'), true, { algorithm: 'ecdsa-p256' });
  const control = await startMtlsControl(dir);
  t.after(async () => {
    await control.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const env: NodeJS.ProcessEnv = { ...process.env, ...control.env };
  delete env.TUG_CONFIG;
  const run = (args: string[]) =>
    execCli(args, { cwd: dir, env }).catch(
      (e: { stdout: string; stderr: string; code?: number }) => ({ ...e, failed: true }),
    );

  const status = await run(['control', 'ca']);
  assert.match(
    status.stderr,
    /^current CA: ECDSA P-256, fingerprint [0-9a-f]{16}, expires \d{4}-\d{2}-\d{2}$/m,
    'tug control ca names the algorithm, fingerprint and expiry of the CA',
  );

  const rotated = await run(['control', 'ca', 'rotate']);
  assert.match(rotated.stderr, /^current CA: ML-DSA-87,/m, 'the rotation defaults to ML-DSA-87');
  assert.match(
    rotated.stderr,
    /^legacy CA: {2}ECDSA P-256, .*\(rotation in progress\)$/m,
    'the P-256 CA is shown as the legacy CA',
  );
  assert.match(
    rotated.stderr,
    /credentials still on it: root; run tug credential rotate with each/,
    'the operator is told which credentials to rotate and how',
  );

  const early = await run(['control', 'ca', 'finish']);
  assert.ok('failed' in early, 'finishing while root is still on the legacy CA fails');
  assert.match(early.stderr, /still on the legacy CA: credential root/, 'and names root');

  const before = decodeCredential(await fs.readFile(control.credentialFile, 'utf8'));
  const moved = await run(['credential', 'rotate']);
  assert.match(
    moved.stderr,
    /^credential root rotated; .* holds the new key$/m,
    'the credential file is rewritten in place',
  );
  const after = decodeCredential(await fs.readFile(control.credentialFile, 'utf8'));
  assert.notEqual(after.key, before.key, 'the file holds a new key');
  assert.equal(certificateAlgorithm(after.ca), 'ml-dsa-87', 'pinned to the new ML-DSA-87 CA');

  const finished = await run(['control', 'ca', 'finish']);
  assert.ok(
    !('failed' in finished),
    `finishing succeeds once nothing depends on the legacy CA: ${finished.stderr}`,
  );
  assert.doesNotMatch(finished.stderr, /legacy CA/, 'no legacy CA is left');
  assert.equal(
    (JSON.parse(finished.stdout) as { legacy: unknown }).legacy,
    null,
    'the JSON result reports no legacy CA',
  );
});
