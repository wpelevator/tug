import test from 'node:test';
import assert from 'node:assert/strict';
import { runDoctorChecks } from './doctor.ts';
import type { DoctorCheck } from './doctor.ts';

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

test('runDoctorChecks starts concurrent checks together and sequential ones one at a time', async () => {
  for (const concurrent of [true, false]) {
    let started = 0;
    let startedWhenFirstFinished = 0;
    const check = (name: string): DoctorCheck<object, Result> => ({
      name,
      run: async () => {
        started += 1;
        await sleep(5);
        startedWhenFirstFinished ||= started;
        return { ok: true };
      },
    });
    await runDoctorChecks([check('a'), check('b'), check('c')], {}, failed, { concurrent });
    assert.equal(
      startedWhenFirstFinished,
      concurrent ? 3 : 1,
      concurrent
        ? 'concurrent checks have all started before the first one finishes'
        : 'sequential checks start one at a time',
    );
  }
});
