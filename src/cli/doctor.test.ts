import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startMtlsControl } from '../../tests/helpers.ts';
import { execCli } from '../../tests/cli-inprocess.ts';
import { keyExchangeCheck } from './tls-checks.ts';
import { explainConnectionError } from './doctor.ts';
import type { ConnectionDoctorCheck, LocalDoctorContext } from './doctor.ts';

test('doctor waits for the node diagnostic instead of returning the queued command id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-doctor-'));
  const control = await startMtlsControl(dir);
  try {
    const registered = await control.registerNode('n1');
    assert.equal(registered.status, 200, 'the diagnostic target should register');
    const started = Date.now();
    const env: NodeJS.ProcessEnv = { ...process.env, ...control.env };
    delete env.TUG_CONFIG;
    await assert.rejects(
      execCli(['doctor', '--node', 'n1', '--timeout', '1'], {
        cwd: dir,
        env,
      }),
      (error: Error & { stderr?: string }) => {
        assert.match(
          error.stderr || '',
          /timed out waiting for command/,
          'doctor should wait for the agent result and time out when the node never polls',
        );
        return true;
      },
    );
    assert.ok(
      Date.now() - started >= 900,
      'doctor should wait about the requested timeout instead of returning as soon as the command is queued',
    );
  } finally {
    await control.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('enabling ingress tells the operator to open ports 80 and 443 and that tug will not', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-ingress-hint-'));
  const control = await startMtlsControl(dir);
  try {
    assert.equal((await control.registerNode('n1')).status, 200, 'the node should register');
    const env: NodeJS.ProcessEnv = { ...process.env, ...control.env };
    delete env.TUG_CONFIG;
    const enabled = await execCli(['node', 'ingress', 'n1'], {
      cwd: dir,
      env,
    });
    assert.match(
      enabled.stderr,
      /Ports 80 and 443 must be open on n1/,
      'enabling prints the port hint',
    );
    assert.match(
      enabled.stderr,
      /tug does not change firewalls/,
      'the hint says tug leaves firewalls alone',
    );
    const disabled = await execCli(['node', 'ingress', 'n1', '--disable'], {
      cwd: dir,
      env,
    });
    assert.equal(disabled.stderr, '', 'removing the role prints no port hint');
  } finally {
    await control.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('doctor prints a missing local Docker daemon as skipped and does not count it as a problem', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-doctor-nodocker-'));
  const control = await startMtlsControl(dir);
  try {
    // A PATH holding only `node` leaves `docker` unrunnable, like a laptop without Docker.
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    await fs.symlink(process.execPath, path.join(bin, 'node'));
    const env: NodeJS.ProcessEnv = { ...process.env, ...control.env, PATH: bin };
    delete env.TUG_CONFIG;
    const run = async (args: string[]) =>
      execCli(['doctor', ...args], { cwd: dir, env }).then(
        (r) => ({ ...r, code: 0 }),
        (e: { stdout: string; stderr: string; code: number }) => e,
      );
    const human = await run([]);
    assert.match(
      human.stdout,
      /^ {2}skip {2}docker +needed only for --build-local$/m,
      'a missing local Docker daemon should print as skipped with its reason',
    );
    const thisMachine = human.stdout.split('\nControl')[0];
    assert.ok(!thisMachine.includes('FAIL'), 'no check under This machine should print FAIL');
    const json = JSON.parse((await run(['--json'])).stdout);
    assert.deepEqual(
      json.local.find((c: { name: string }) => c.name === 'docker'),
      { name: 'docker', ok: true, skipped: 'needed only for --build-local' },
      'the JSON document marks the check skipped and ok so scripts do not count it',
    );
    assert.equal(
      json.local.every((c: { ok: boolean }) => c.ok),
      true,
      'no local check fails when only Docker is missing',
    );
    const keyExchange = json.local.find((c: { name: string }) => c.name === 'key_exchange');
    assert.equal(
      keyExchange?.ok,
      true,
      'doctor reports hybrid key exchange on a supported runtime',
    );
    assert.match(
      keyExchange?.output ?? '',
      /^X25519MLKEM768 with control \(Node \S+, OpenSSL \S+\)$/,
      'the key_exchange check reports the group negotiated with control and the runtime',
    );
  } finally {
    await control.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the key_exchange check passes any ML-KEM group, fails a classical one and names the side that lacks ML-KEM', () => {
  const versions = { node: '24.19.0', openssl: '3.5.4' };
  assert.deepEqual(
    keyExchangeCheck({ negotiated: 'X25519MLKEM768', supported: true, versions }),
    {
      ok: true,
      output: 'X25519MLKEM768 with control (Node 24.19.0, OpenSSL 3.5.4)',
    },
    'a hybrid connection to control passes with the group and runtime as its detail',
  );
  assert.equal(
    keyExchangeCheck({ negotiated: 'SecP384r1MLKEM1024', supported: true, versions }).ok,
    true,
    'any group with ML-KEM in it is post-quantum, not only the default X25519MLKEM768',
  );
  const controlSide = keyExchangeCheck({ negotiated: 'X25519', supported: true, versions });
  assert.equal(
    controlSide.ok,
    false,
    'a classical group negotiated with control is a doctor failure',
  );
  assert.match(
    controlSide.error ?? '',
    /^control negotiated X25519, classical .*control's runtime does not, or something between them terminates TLS: upgrade control with tug control upgrade$/,
    'when this machine offers the hybrid group, the error blames control and names the fix',
  );
  const localSide = keyExchangeCheck({
    negotiated: 'X25519',
    supported: false,
    versions: { node: '24.19.0', openssl: '3.0.13' },
  });
  assert.match(
    localSide.error ?? '',
    /Node 24\.19\.0, OpenSSL 3\.0\.13 cannot offer X25519MLKEM768: run tug on Node 24\.19\+$/,
    'when this machine lacks ML-KEM, the error names its runtime and the fix',
  );
  assert.deepEqual(
    keyExchangeCheck({ negotiated: undefined, supported: true, versions }),
    {
      ok: true,
      skipped:
        'not verified: control unreachable; this machine offers X25519MLKEM768 (Node 24.19.0, OpenSSL 3.5.4)',
    },
    'an unreachable control is reported as not verified, never as a pass',
  );
  assert.match(
    keyExchangeCheck({ negotiated: null, supported: true, versions }).output ?? '',
    /^X25519MLKEM768 offered \(Node 24\.19\.0, OpenSSL 3\.5\.4\); the runtime did not report/,
    'a connection whose group the runtime does not report falls back to what this runtime offers',
  );
  assert.equal(
    keyExchangeCheck({ negotiated: undefined, supported: false, versions }).ok,
    false,
    'a runtime without ML-KEM fails even when control cannot be reached',
  );
});

test('explainConnectionError returns the first explanation and rethrows an error no check explains', async () => {
  const ctx: LocalDoctorContext = { capture: async () => '' };
  const checks: ConnectionDoctorCheck[] = [
    {
      name: 'first',
      explain: async (e) => ((e as Error).message === 'a' ? { ok: false, error: 'A' } : null),
    },
    { name: 'second', explain: async () => ({ ok: false, error: 'B' }) },
  ];
  assert.deepEqual(
    await explainConnectionError(checks, new Error('a'), ctx),
    { name: 'first', ok: false, error: 'A' },
    'the first check that recognizes the error names the result',
  );
  assert.deepEqual(
    await explainConnectionError(checks, new Error('z'), ctx),
    { name: 'second', ok: false, error: 'B' },
    'a check that declines passes the error to the next one',
  );
  const unexplained = new Error('connection refused');
  await assert.rejects(
    explainConnectionError(checks.slice(0, 1), unexplained, ctx),
    (e: unknown) => e === unexplained,
    'an error no check explains is rethrown unchanged, so the command fails with it',
  );
});
