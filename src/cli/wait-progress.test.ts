import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Command } from 'commander';
import { writeStubDocker } from '../../tests/helpers.ts';
import { Pki, identityUri, serverNames } from '../pki.ts';
import { serverTlsOptions } from '../control/tls-server.ts';
import { waitForCommand } from './commands/context.ts';
import { testRuntime } from '../../tests/cli-runtime.ts';
import type { ResolvedCliConfig } from './config.ts';
import { packageVersion } from '../images/image.ts';
import { registerBackup } from './commands/backup.ts';
import { registerRestore } from './commands/restore.ts';
import { registerDeploy } from './commands/deploy.ts';
import { registerNode } from './commands/node.ts';
import { registerControl } from './commands/control.ts';

test('long-wait commands report progress on stderr and retain their results and wait semantics', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-wait-progress-'));
  const pki = await Pki.load(dir, true);
  const issued = await pki.issueServer(serverNames('https://localhost:8443'));
  const { credential } = await pki.issueClient(
    identityUri('operator', 'test'),
    86_400_000,
    'https://localhost:8443',
  );
  let routes: Record<string, unknown> = {};
  // Routes that read the request and never answer, like control waiting on a repository lock.
  const hang = new Set<string>();
  const requested: string[] = [];
  const bodies: Record<string, unknown> = {};
  const urls: string[] = [];
  const raw: Record<string, { type: string | undefined; bytes: Buffer }> = {};
  const server = https.createServer(serverTlsOptions({ ...issued, ca: pki.caPem }), (req, res) => {
    const route = `${req.method} ${req.url?.split('?')[0]}`;
    requested.push(route);
    urls.push(req.url ?? '');
    // The CLI's version preflight runs before any API request route inside the same process.
    res.setHeader('x-tug-version', packageVersion());
    if (route === 'GET /api/v1/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ v: packageVersion() }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      raw[route] = { type: req.headers['content-type'], bytes: Buffer.concat(chunks) };
      try {
        bodies[route] = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        delete bodies[route];
      }
      if (hang.has(route)) return;
      const body = routes[route];
      res.writeHead(body === undefined ? 500 : 200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          (typeof body === 'function' ? body() : body) ?? { error: 'unexpected route' },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = {
    file: path.join(dir, 'tug.yml'),
    localFile: path.join(dir, 'tug.local.yml'),
    fileExists: false,
    controlUrl: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
    credential,
    project: 'site',
    commandDefaults: {},
    nodeDefaults: {},
    nodes: {},
  } as unknown as ResolvedCliConfig;
  // What a run sees of its process: change these between runs instead of patching this process.
  const session = { env: { ...process.env } as NodeJS.ProcessEnv, cwd: process.cwd(), input: '' };
  const newRun = () => {
    const made = testRuntime({ env: session.env, cwd: session.cwd, input: session.input });
    made.rt.state.config = config;
    return made;
  };
  let last = newRun();
  const out: string[] = [];
  const err: string[] = [];
  const run = async (...args: string[]) => {
    out.length = 0;
    err.length = 0;
    requested.length = 0;
    urls.length = 0;
    // One CLI process is one new runtime: it remembers nothing of the previous run.
    last = newRun();
    const program = new Command();
    registerBackup(last.rt, program);
    registerRestore(last.rt, program);
    registerDeploy(last.rt, program);
    registerControl(last.rt, program);
    registerNode(last.rt, program);
    try {
      await program.parseAsync(args, { from: 'user' });
    } finally {
      if (last.stdout()) out.push(last.stdout());
      if (last.stderr()) err.push(last.stderr());
    }
  };
  try {
    await t.test('target selection validation completes before progress starts', async () => {
      await assert.rejects(
        run('backup', 'run', 'service:db', '--select'),
        /--select cannot be combined with explicit targets/,
        'backup selection must still reject conflicting targets before queueing work',
      );
      assert.deepEqual(requested, [], 'invalid backup selection must not contact control');
      assert.deepEqual(
        err,
        [],
        'backup progress must not start while target selection is unresolved',
      );
      await assert.rejects(
        run('restore', 'run', 'service:db', '--select-snapshot', '--from', 'latest'),
        /--select-snapshot cannot be combined with --from/,
        'restore selection must still reject conflicting snapshot options',
      );
      assert.deepEqual(requested, [], 'invalid restore selection must not contact control');
      assert.deepEqual(err, [], 'restore progress must not start before selection validation');
    });
    await t.test(
      'rollback reports state and keeps JSON clean, with no-wait skipping polling',
      async () => {
        routes = {
          'POST /api/v1/rollback': { deployment: { id: 'dep1', state: 'rolling_out' } },
          'GET /api/v1/deployments/dep1': { id: 'dep1', state: 'succeeded' },
        };
        await run('rollback', '--json');
        assert.equal(
          JSON.parse(out.join('')).deployment.state,
          'succeeded',
          'rollback JSON must contain only its final result',
        );
        assert.match(
          err.join(''),
          /Deployment dep1: rolling_out.*Deployment dep1: succeeded/s,
          'rollback must report observed deployment state changes',
        );
        await run('rollback', '--json', '--no-wait');
        assert.deepEqual(
          requested,
          ['GET /api/v1/version', 'POST /api/v1/rollback'],
          'no-wait rollback must not poll deployments (the version preflight runs once per process)',
        );
        assert.doesNotMatch(
          err.join(''),
          /Deployment dep1:/,
          'no-wait rollback must skip rollout stages',
        );
      },
    );
    await t.test('backup reports pending targets, success and no-wait', async () => {
      routes = {
        'POST /api/v1/backups/run': { runs: [{ runId: 'b1', target: 'service:db' }], errors: [] },
        'GET /api/v1/backups': {
          runs: [
            {
              id: 'b1',
              target: 'service:db',
              state: 'succeeded',
              snapshot_id: '123456789',
              added_bytes: 1024,
            },
          ],
        },
      };
      await run('backup', 'run');
      assert.match(
        err.join(''),
        /Waiting for backups: service:db/,
        'backup waits must identify their targets immediately',
      );
      assert.match(
        out.join(''),
        /snapshot 12345678/,
        'successful backup summaries must remain on stdout',
      );
      await run('backup', 'run', '--no-wait');
      assert.deepEqual(
        requested,
        ['GET /api/v1/version', 'POST /api/v1/backups/run'],
        'no-wait backup must not poll runs (the version preflight runs once per process)',
      );
      assert.doesNotMatch(
        err.join(''),
        /Waiting for backups/,
        'no-wait backup must skip wait progress',
      );
    });
    await t.test('backup timeout preserves nonzero exit and running-work explanation', async () => {
      await run('backup', 'run', '--timeout', '0');
      assert.equal(last.rt.exitCode, 1, 'backup timeouts must exit nonzero');
      assert.match(
        err.join(''),
        /keep running on the node/,
        'backup timeout must explain that remote work continues',
      );
    });
    await t.test(
      'restore reports queued and terminal state, and preview does not wait',
      async () => {
        const plan = {
          target: 'volume:data',
          node: 'n1',
          snapshotId: 'snap1',
          mode: 'scratch',
          scratchVolume: 'recovered',
          writers: [],
          safetyBackup: false,
        };
        routes = {
          'POST /api/v1/restores': { confirmed: true, plan, restoreId: 'r1' },
          'GET /api/v1/restores': {
            restores: [{ id: 'r1', state: 'succeeded', scratch_volume: 'recovered' }],
          },
        };
        await run('restore', 'run', 'volume:data', '--confirm');
        assert.match(
          err.join(''),
          /Restore r1: queued.*Restore r1: succeeded/s,
          'restores must report queued and observed state changes',
        );
        assert.match(
          out.join(''),
          /files are in volume recovered/,
          'restore completion must retain its recovered volume location',
        );
        routes['POST /api/v1/restores'] = { confirmed: false, plan };
        await run('restore', 'run', 'volume:data');
        assert.deepEqual(
          requested,
          ['GET /api/v1/version', 'POST /api/v1/restores'],
          'restore preview must never poll or execute a restore (the version preflight runs once per process)',
        );
        assert.doesNotMatch(err.join(''), /Restore r1:/, 'restore preview must skip wait progress');
      },
    );
    await t.test(
      'backup and restore report intermediate states and restore interruptions fail',
      async () => {
        let polls = 0;
        routes = {
          'POST /api/v1/backups/run': { runs: [{ runId: 'b1', target: 'service:db' }], errors: [] },
          'GET /api/v1/backups': () => ({
            runs: [
              {
                id: 'b1',
                target: 'service:db',
                state: ++polls === 1 ? 'running' : 'failed',
                error: 'backup failed',
              },
            ],
          }),
        };
        await run('backup', 'run');
        assert.match(
          err.join(''),
          /Backups: service:db: running/,
          'backup progress must report the observed state of pending targets',
        );
        assert.equal(last.rt.exitCode, 1, 'failed backups must still exit nonzero');
        polls = 0;
        routes = {
          'POST /api/v1/restores': {
            confirmed: true,
            restoreId: 'r1',
            plan: {
              target: 'service:db',
              node: 'n1',
              snapshotId: 'snap1',
              mode: 'in-place',
              writers: ['web'],
              safetyBackup: true,
            },
          },
          'GET /api/v1/restores': () => ({
            restores: [
              {
                id: 'r1',
                state: ++polls === 1 ? 'restoring' : 'interrupted',
                error: 'restore failed',
              },
            ],
          }),
        };
        await run('restore', 'run', 'service:db', '--confirm');
        assert.match(
          err.join(''),
          /Restore r1: restoring.*Restore r1: interrupted/s,
          'restore progress must report observed intermediate and terminal states',
        );
        assert.match(
          err.join(''),
          /services stay stopped/,
          'restore interruptions must retain the recovery instructions',
        );
        assert.equal(last.rt.exitCode, 1, 'interrupted restores must still exit nonzero');
      },
    );
    await t.test('queued command waits report states and preserve failure results', async () => {
      err.length = 0;
      routes = {
        'GET /api/v1/commands/c1': { state: 'failed', result_json: '{"error":"offline"}' },
      };
      const direct = newRun();
      const result = await waitForCommand(direct.rt, 'c1');
      err.push(direct.stderr());
      assert.equal(
        result.state,
        'failed',
        'command waits must return the terminal result for callers to handle',
      );
      assert.match(
        err.join(''),
        /Command c1: failed/,
        'shared waits for restart, logs and doctor must report observed states',
      );
    });
    await t.test('node installs report stages and only wait when requested', async () => {
      const previousEnv = session.env;
      const bin = path.join(dir, 'bin');
      await fs.mkdir(bin);
      await writeStubDocker(bin);
      await fs.writeFile(
        path.join(bin, 'ssh'),
        '#!' +
          process.execPath +
          '\nif (process.argv.at(-1).includes("agent identity")) process.stdout.write("csr");\n',
        { mode: 0o755 },
      );
      session.env = { ...session.env, PATH: bin + path.delimiter + session.env.PATH };
      routes = {
        'GET /api/v1/ca': { current: { algorithm: 'ml-dsa-87' } },
        'POST /api/v1/nodes/n1/identity': { node: { id: 'n1', name: 'n1' } },
        'GET /api/v1/nodes': { nodes: [{ name: 'n1', last_seen_at: '2099-01-01T00:00:00.000Z' }] },
      };
      try {
        await run('node', 'add', 'root@n1', '--name', 'n1', '--no-wait', '-y');
        assert.doesNotMatch(
          err.join(''),
          /Waiting for node/,
          'no-wait node installs must skip reporting waits',
        );
        assert.ok(
          !requested.includes('GET /api/v1/nodes'),
          'no-wait node installs must not poll reporting',
        );
        await run('node', 'add', 'root@n1', '--name', 'n1', '-y');
        assert.equal(
          JSON.parse(out.join('')).reporting,
          true,
          'node installs must still return their reporting result',
        );
        assert.match(
          err.join(''),
          /Checking host n1.*Creating identity for node n1.*Installing agent on node n1.*Waiting for node n1 to report/s,
          'node installs must report preparation, identity, installation and reporting stages',
        );
      } finally {
        session.env = previousEnv;
      }
    });
    await t.test(
      'backup destination set --retention sends the mode, and only it when no credentials are given',
      async () => {
        routes = {
          'POST /api/v1/backup/destination': {
            ok: true,
            url: 'rest:http://backup.internal:8000/tug',
            envNames: [],
            retention: 'external',
          },
          'POST /api/v1/backup/destination/check': { checkId: 'chk_1' },
          'GET /api/v1/backup/destination': {
            configured: true,
            checkResult: {
              checkId: 'chk_1',
              state: 'done',
              ok: true,
              from: 'control',
              url: 'rest:http://backup.internal:8000/tug',
              retention: 'external',
              repositories: [],
              nodes: [],
            },
          },
        };
        await run(
          'backup',
          'destination',
          'set',
          'rest:http://backup.internal:8000/tug',
          '--retention',
          'external',
        );
        assert.deepEqual(
          bodies['POST /api/v1/backup/destination'],
          { url: 'rest:http://backup.internal:8000/tug', retention: 'external' },
          'with only --retention the request carries no env, so control keeps the stored credentials',
        );
        assert.match(
          err.join(''),
          /retention is external: tug will not prune/,
          'the operator is told what they now own',
        );
        assert.match(
          err.join(''),
          /retention: external\. tug never prunes.*does not test delete permission/s,
          'the check reports the mode and that delete permission is not probed',
        );
        await run('backup', 'destination', 'set', 'rest:http://backup.internal:8000/tug');
        assert.deepEqual(
          bodies['POST /api/v1/backup/destination'],
          { url: 'rest:http://backup.internal:8000/tug', env: {} },
          'without --retention the request is what it always was',
        );
        await run('backup', 'destination', 'set', '--retention', 'external', '--no-check');
        assert.deepEqual(
          bodies['POST /api/v1/backup/destination'],
          { retention: 'external' },
          'with --retention alone the request is the mode only, naming no URL and carrying no credentials',
        );
        await assert.rejects(
          run('backup', 'destination', 'set'),
          /pass the destination URL, or --retention/,
          'a set with neither a URL nor a mode says what to pass',
        );
        await assert.rejects(
          run(
            'backup',
            'destination',
            'set',
            '--env',
            'AWS_ACCESS_KEY_ID',
            '--retention',
            'external',
          ),
          /--env needs the destination URL/,
          'credentials without a URL are not a mode change',
        );
      },
    );
    await t.test(
      'backup list prints retention and lock state, and --check applies the two-strike rule',
      async () => {
        const listing = (retention: unknown, cause: unknown = null) => ({
          destinationConfigured: true,
          control: null,
          targets: [
            {
              target: 'service:db',
              node: 'n1',
              schedule: '0 3 * * *',
              enabled: true,
              nextRunAt: '2026-11-02T03:00:00.000Z',
              lastSuccessAt: '2026-11-01T03:00:00.000Z',
              lastStatus: 'succeeded',
              problem: null,
              retention,
              cause,
            },
          ],
          runs: [],
        });
        routes = {
          'GET /api/v1/backups': listing({ state: 'failed', failures: 1, message: 'overlap' }),
        };
        await run('backup', 'list', '--check');
        assert.match(out.join(''), /retention failed \(1 run\)/, 'list shows a failing retention');
        assert.notEqual(last.rt.exitCode, 1, 'one failed prune does not fail --check');
        routes = {
          'GET /api/v1/backups': listing({ state: 'failed', failures: 2, message: 'denied' }),
        };
        await run('backup', 'list', '--check');
        assert.match(err.join(''), /PROBLEM service:db: retention is failing/, 'two do');
        assert.equal(last.rt.exitCode, 1, 'two consecutive failures exit nonzero');
        routes = {
          'GET /api/v1/backups': listing({ state: 'ok', failures: 0 }, 'locked'),
        };
        await run('backup', 'list');
        assert.match(
          out.join(''),
          /retention ok.*REPOSITORY LOCKED/s,
          'list marks a target whose newest run failed on restic lock exit',
        );
        routes = {
          'GET /api/v1/backups': listing({
            state: 'failed',
            failures: 1,
            locked: true,
            message: 'locked',
          }),
        };
        await run('backup', 'list');
        assert.match(
          out.join(''),
          /retention failed \(1 run, locked\).*REPOSITORY LOCKED/s,
          'list marks a target whose retention failed on restic lock exit',
        );
        routes = { 'GET /api/v1/backups': listing({ state: 'ok', failures: 0 }) };
        await run('backup', 'list');
        assert.doesNotMatch(
          out.join(''),
          /REPOSITORY LOCKED/,
          'a target with no lock failure carries no marker',
        );
        routes = { 'GET /api/v1/backups': listing({ state: 'external', failures: 0 }) };
        await run('backup', 'list', '--check');
        assert.match(out.join(''), /retention external/, 'list shows external retention');
        assert.equal(last.rt.exitCode, undefined, 'external retention passes --check');
      },
    );
    await t.test('control backup and restore keep JSON results on stdout', async () => {
      routes = {
        'POST /api/v1/control/backups/run': { artifactRef: 'backup.tgz' },
        'POST /api/v1/control/restore': { restartRequired: true },
      };
      await run('control', 'backup', '--local');
      assert.equal(
        JSON.parse(out.join('')).artifactRef,
        'backup.tgz',
        'control backup must retain its JSON result',
      );
      assert.match(
        err.join(''),
        /Creating control-plane backup/,
        'control backup must report its active operation',
      );
      await run('control', 'restore', 'backup.tgz', '--confirm');
      assert.equal(
        JSON.parse(out.join('')).restartRequired,
        true,
        'control restore must retain its restart instruction',
      );
      assert.match(
        err.join(''),
        /Restoring control-plane backup/,
        'control restore must report its active operation',
      );
      assert.match(
        err.join(''),
        /run `tug control restart/,
        'control restore must name `tug control restart` as the next step when a restart is required',
      );
    });
    await t.test(
      'control backup --download saves a private copy and never overwrites',
      async () => {
        routes = {
          'POST /api/v1/control/backups/run': {
            backupId: 'cbak_x',
            artifactRef: '/data/x.tar.gz',
            images: false,
          },
          'GET /api/v1/control/backups/cbak_x/download': { archive: true },
        };
        const file = path.join(dir, 'saved.tar.gz');
        await run('control', 'backup', '--download', '-o', file);
        assert.equal(
          JSON.parse(out.join('')).downloadedTo,
          file,
          'the result names where the archive was saved',
        );
        assert.equal(
          JSON.parse(out.join('')).serverCopy,
          '/data/x.tar.gz',
          'the result names the copy that stays on control',
        );
        assert.match(
          err.join(''),
          /Saved .*saved\.tar\.gz: without build images, no workload volumes\. It contains the master key and the CA private key.*A copy also stays on control at \/data\/x\.tar\.gz/s,
          'the message says what was saved, what it contains and where the server copy remains',
        );
        assert.equal(
          await fs.readFile(file, 'utf8'),
          JSON.stringify({ archive: true }),
          'the downloaded bytes are written to the chosen file',
        );
        assert.equal(
          (await fs.stat(file)).mode & 0o777,
          0o600,
          'the archive holds the master key and the CA key, so only its owner may read it',
        );
        await assert.rejects(
          run('control', 'backup', '-o', file),
          /already exists/,
          'an existing file is never overwritten',
        );
        assert.equal(
          await fs.readFile(file, 'utf8'),
          JSON.stringify({ archive: true }),
          'a refused overwrite leaves the earlier archive intact',
        );
        assert.deepEqual(
          requested.filter((route) => route === 'POST /api/v1/control/backups/run'),
          [],
          'a taken output name is refused before a backup is created on control',
        );
        const previousCwd = session.cwd;
        session.cwd = dir;
        try {
          await run('control', 'backup', '--download');
        } finally {
          session.cwd = previousCwd;
        }
        assert.ok(
          await fs.stat(path.join(dir, 'tug-control-backup-cbak_x.tar.gz')),
          '--download without -o saves ./tug-control-backup-<id>.tar.gz',
        );
        await run('control', 'backup', '--local');
        assert.ok(
          !requested.includes('GET /api/v1/control/backups/cbak_x/download'),
          'without --download nothing is downloaded',
        );
      },
    );
    await t.test(
      'control backup explains a client timeout instead of printing the transport error',
      async () => {
        const savedEnv = session.env;
        session.env = { ...savedEnv, TUG_CONTROL_BACKUP_WAIT_MS: '400' };
        hang.add('POST /api/v1/control/backups/run');
        try {
          for (const args of [[], ['--local']]) {
            const started = Date.now();
            await assert.rejects(
              run('control', 'backup', ...args),
              (error: Error) => {
                assert.match(
                  error.message,
                  /control did not answer within \d+ seconds; the backup may still be running, or waiting for the repository lock, on control\. Its outcome is in `tug backup list`/,
                  'a timed-out control backup says it may still be running and where its outcome shows',
                );
                assert.doesNotMatch(
                  error.message,
                  /UND_ERR_HEADERS_TIMEOUT|could not reach control/,
                  'the raw undici error and the unreachable-control wording are not shown',
                );
                return true;
              },
              `control backup ${args.join(' ')} fails with the explained timeout`,
            );
            assert.ok(
              Date.now() - started >= 350,
              'the CLI waits for the configured time instead of giving up early',
            );
          }
        } finally {
          hang.clear();
          session.env = savedEnv;
        }
      },
    );
    await t.test(
      'control backup waits longer than the 30 minute control job limit and the transport default',
      async () => {
        const { CONTROL_BACKUP_WAIT_MS } = await import('../protocol.ts');
        const { CONTROL_JOB_LIMIT_MS } = await import('../backup/control-backup.ts');
        assert.ok(
          CONTROL_BACKUP_WAIT_MS >= CONTROL_JOB_LIMIT_MS + 5 * 60_000,
          "the CLI must outwait control's longest control backup (lock wait included) with slack",
        );
      },
    );
    await t.test(
      'control restore --from-destination sends the login and rejects mixed targets',
      async () => {
        routes = { 'POST /api/v1/control/restore': { restartRequired: true } };
        await assert.rejects(
          run('control', 'restore', '--confirm'),
          /name an archive path, or use --from-file or --from-destination/,
          'a restore must name its source',
        );
        await assert.rejects(
          run('control', 'restore', 'a.tgz', '--from-destination', 's3:https://h/b', '--confirm'),
          /name an archive path, or use --from-file or --from-destination/,
          'a restore has one source',
        );
        await assert.rejects(
          run('control', 'restore', 'a.tgz', '--env', 'AWS_ACCESS_KEY_ID', '--confirm'),
          /--env goes with --from-destination/,
          'credential variables only make sense for a destination',
        );
        const savedEnv = session.env;
        session.env = {
          ...session.env,
          TUG_TEST_KEY: 'AKIA1',
          TUG_TEST_SECRET: 'secret1',
          TUG_CONTROL_BACKUP_PASSWORD:
            'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        try {
          await run(
            'control',
            'restore',
            '--from-destination',
            's3:https://s3.example.com/bucket/tug',
            '--env',
            'TUG_TEST_KEY,TUG_TEST_SECRET',
            '--confirm',
          );
        } finally {
          session.env = savedEnv;
        }
        assert.deepEqual(
          bodies['POST /api/v1/control/restore'],
          {
            fromDestination: {
              url: 's3:https://s3.example.com/bucket/tug',
              env: { TUG_TEST_KEY: 'AKIA1', TUG_TEST_SECRET: 'secret1' },
              password: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            },
            confirm: true,
            verify: false,
          },
          'the destination, its credential values and the control password are sent to control',
        );
      },
    );
    await t.test('backup password --control asks for the control repository', async () => {
      routes = {
        'GET /api/v1/backup/repository-password': {
          control: true,
          repository: 's3:x/_control',
          password: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      };
      await run('backup', 'password', '--control');
      assert.equal(
        JSON.parse(out.join('')).control,
        true,
        'the control password is printed as JSON on stdout',
      );
    });
    await t.test(
      'control backup stores the backup in the destination by default and says where',
      async () => {
        routes = {
          'POST /api/v1/control/backups/run': {
            ok: true,
            stored: 'destination',
            snapshotId: 'abc12345',
            repository: 's3:x/_control',
          },
        };
        await run('control', 'backup');
        assert.deepEqual(
          bodies['POST /api/v1/control/backups/run'],
          { toDestination: true },
          'a plain control backup is asked to go to the destination, like tug backup run',
        );
        const printed = JSON.parse(out.join(''));
        assert.equal(printed.snapshotId, 'abc12345', 'the snapshot id is printed');
        assert.equal(printed.stored, 'destination', 'the result says where the backup is');
        await assert.rejects(
          run('control', 'backup', '--no-images'),
          /--no-images applies to an archive; add --local or -o/,
          'a destination backup never holds images, so asking to leave them out is a mistake',
        );
      },
    );
    await t.test(
      '--local makes an archive on the control host, and -o or --download imply it',
      async () => {
        routes = {
          'POST /api/v1/control/backups/run': {
            backupId: 'cbak_l',
            artifactRef: '/data/l.tar.gz',
            images: true,
            stored: 'control-host',
          },
        };
        await run('control', 'backup', '--local');
        assert.deepEqual(
          bodies['POST /api/v1/control/backups/run'],
          { images: true },
          '--local asks for an archive with the retained images',
        );
        await run('control', 'backup', '--local', '--no-images');
        assert.deepEqual(
          bodies['POST /api/v1/control/backups/run'],
          { images: false },
          '--no-images leaves them out of an archive',
        );
        assert.equal(
          JSON.parse(out.join('')).stored,
          'control-host',
          'the result says the archive is on the control host',
        );
      },
    );
    await t.test(
      'control backup list shows what is on the host and what is really in the destination',
      async () => {
        routes = {
          'GET /api/v1/control/backups': {
            destinationConfigured: true,
            repository: 's3:x/_control',
            local: [
              {
                id: 'cbak_1',
                createdAt: '2026-01-01T00:00:00Z',
                path: '/data/c.tar.gz',
                onDisk: true,
                sizeBytes: 2048,
                images: true,
              },
            ],
            remote: {
              state: 'ok',
              snapshots: [
                {
                  shortId: 'abcd1234',
                  time: '2026-01-02T00:00:00Z',
                  tags: ['control', 'images:none', 'tug:1.0.0'],
                  sizeBytes: 4096,
                },
              ],
            },
          },
        };
        await run('control', 'backup', 'list');
        const text = out.join('\n');
        assert.match(
          text,
          /cbak_1.*with images.*\/data\/c\.tar\.gz/,
          'the copy on the host says it holds images',
        );
        assert.match(
          text,
          /abcd1234.*no images.*tug:1\.0\.0/,
          'the snapshot id and its exclusions are shown',
        );
        assert.match(
          text,
          /never workload volumes/,
          'the listing says workload volumes are never included',
        );
      },
    );
    await t.test(
      'a control restore without --confirm only checks the backup, and --snapshot goes with the destination',
      async () => {
        routes = { 'POST /api/v1/control/restore': { verified: true, projects: 2 } };
        await run('control', 'restore', '/data/a.tar.gz');
        assert.deepEqual(
          bodies['POST /api/v1/control/restore'],
          { artifactRef: '/data/a.tar.gz', confirm: false, verify: true },
          'an unconfirmed restore is sent as a verification, like a restore run preview',
        );
        assert.match(
          err.join(''),
          /only checked the backup and changed nothing; add --confirm/,
          'the preview says nothing changed and how to apply it',
        );
        await run('control', 'restore', '/data/a.tar.gz', '--confirm');
        assert.deepEqual(
          bodies['POST /api/v1/control/restore'],
          { artifactRef: '/data/a.tar.gz', confirm: true, verify: false },
          'a confirmed restore is applied',
        );
        await assert.rejects(
          run('control', 'restore', '/data/a.tar.gz', '--snapshot', 'abcd1234', '--confirm'),
          /--snapshot goes with --from-destination/,
          'a snapshot id only means something for a destination',
        );
      },
    );
    await t.test(
      'control restore --from-file uploads the archive instead of naming a server path',
      async () => {
        routes = { 'POST /api/v1/control/restore': { restartRequired: true } };
        const archive = path.join(dir, 'recovery.tar.gz');
        const bytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
        await fs.writeFile(archive, bytes);
        await run('control', 'restore', '--from-file', archive, '--confirm');
        assert.ok(
          urls.includes('/api/v1/control/restore?confirm=1'),
          'the upload asks for the restore to be confirmed',
        );
        assert.deepEqual(
          raw['POST /api/v1/control/restore'].bytes,
          bytes,
          'the archive is sent byte for byte as the request body',
        );
        assert.equal(
          raw['POST /api/v1/control/restore'].type,
          'application/gzip',
          'it is marked as an archive',
        );
        await run('control', 'restore', '--from-file', archive);
        assert.ok(
          urls.includes('/api/v1/control/restore?verify=1') &&
            !urls.includes('/api/v1/control/restore?confirm=1'),
          'an unconfirmed upload asks only to verify, so nothing is applied',
        );
        await assert.rejects(
          run('control', 'restore', '/data/a.tar.gz', '--from-file', archive, '--confirm'),
          /--from-file takes no archive path/,
          'an archive is either local or on the control host',
        );
        await assert.rejects(
          run('control', 'restore', '--from-file', path.join(dir, 'missing.tar.gz'), '--confirm'),
          /does not exist/,
          'a missing file is refused before anything is sent',
        );
      },
    );
    await t.test(
      'control restore --password-stdin reads only the password from stdin and the credentials from the environment',
      async () => {
        routes = { 'POST /api/v1/control/restore': { restartRequired: true } };
        const savedEnv = session.env;
        const feed = (text: string) => {
          session.input = text;
        };
        session.env = { ...session.env, TUG_TEST_KEY: 'AKIA2', TUG_TEST_SECRET: 'secret2' };
        try {
          feed('\n' + 'b'.repeat(64) + '\nignored\n');
          await run(
            'control',
            'restore',
            '--from-destination',
            's3:https://s3.example.com/bucket/tug',
            '--env',
            'TUG_TEST_KEY,TUG_TEST_SECRET',
            '--password-stdin',
            '--confirm',
          );
          assert.deepEqual(
            bodies['POST /api/v1/control/restore'],
            {
              fromDestination: {
                url: 's3:https://s3.example.com/bucket/tug',
                env: { TUG_TEST_KEY: 'AKIA2', TUG_TEST_SECRET: 'secret2' },
                password: 'b'.repeat(64),
              },
              confirm: true,
              verify: false,
            },
            'the first non-empty stdin line is the password and the credentials come from the environment',
          );
          delete session.env.TUG_TEST_SECRET;
          feed('b'.repeat(64) + '\n');
          await assert.rejects(
            run(
              'control',
              'restore',
              '--from-destination',
              's3:https://s3.example.com/bucket/tug',
              '--env',
              'TUG_TEST_KEY,TUG_TEST_SECRET',
              '--password-stdin',
              '--confirm',
            ),
            /with --password-stdin, set TUG_TEST_SECRET in the environment/,
            'stdin carries only the password, so a credential missing from the environment is named',
          );
          feed('');
          await assert.rejects(
            run(
              'control',
              'restore',
              '--from-destination',
              's3:https://s3.example.com/bucket/tug',
              '--password-stdin',
              '--confirm',
            ),
            /expected the control password on stdin/,
            'an empty stdin is an error, not an empty password',
          );
          await assert.rejects(
            run('control', 'restore', '/data/a.tar.gz', '--password-stdin', '--confirm'),
            /--password-stdin goes with --from-destination/,
            'the flag only means something for a destination',
          );
        } finally {
          session.env = savedEnv;
          session.input = '';
        }
      },
    );
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
