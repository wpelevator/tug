import test from 'node:test';
import assert from 'node:assert/strict';
import { explainConnectionError, runDoctorChecks } from './doctor.ts';
import type { ConnectionDoctorCheck, DoctorCheck, LocalDoctorContext } from './doctor.ts';

type Result = { ok: boolean; detail?: string; error?: string };
const failed = (error: unknown): Result => ({ ok: false, error: (error as Error).message });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('runDoctorChecks reports every applicable check in list order and turns a throw into a failure', async () => {
  const checks: DoctorCheck<{ value: string }, Result>[] = [
    { name: 'slow', run: async (ctx) => (await sleep(20), { ok: true, detail: ctx.value }) },
    { name: 'skipped', applies: () => false, run: async () => ({ ok: true }) },
    {
      name: 'broken',
      run: async () => {
        throw new Error('daemon down');
      },
    },
    { name: 'fast', applies: async () => true, run: async () => ({ ok: true }) },
  ];
  for (const concurrent of [false, true])
    assert.deepEqual(
      await runDoctorChecks(checks, { value: 'v' }, failed, { concurrent }),
      [
        { name: 'slow', ok: true, detail: 'v' },
        { name: 'broken', ok: false, error: 'daemon down' },
        { name: 'fast', ok: true },
      ],
      `results keep the list order, leave out checks that do not apply and report a throw as a failure (concurrent: ${concurrent})`,
    );
});

test('runDoctorChecks reports a check whose applies throws as failed rather than dropping it', async () => {
  const checks: DoctorCheck<object, Result>[] = [
    {
      name: 'probe',
      applies: () => {
        throw new Error('cannot tell');
      },
      run: async () => ({ ok: true }),
    },
  ];
  assert.deepEqual(
    await runDoctorChecks(checks, {}, failed),
    [{ name: 'probe', ok: false, error: 'cannot tell' }],
    'an error deciding whether a check applies is a failed check, so it stays visible',
  );
});

test('runDoctorChecks starts concurrent checks together', async () => {
  const started: string[] = [];
  const check = (name: string): DoctorCheck<object, Result> => ({
    name,
    run: async () => {
      started.push(name);
      await sleep(30);
      return { ok: true };
    },
  });
  const begin = Date.now();
  await runDoctorChecks([check('a'), check('b'), check('c')], {}, failed, { concurrent: true });
  assert.ok(
    Date.now() - begin < 85,
    'three 30 ms checks run concurrently finish in about the time of one',
  );
  assert.deepEqual(started, ['a', 'b', 'c'], 'every check started');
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
    (e) => e === unexplained,
    'an error no check explains is rethrown unchanged, so the command fails with it',
  );
});
