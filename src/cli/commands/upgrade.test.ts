import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execCli } from '../../../tests/cli-inprocess.ts';

/** A fake `docker` that logs every call and answers the few queries `control upgrade` makes from files in $FAKE_DIR. */
const FAKE_DOCKER = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), args.join(' ') + '\\n');
const [cmd, sub] = args;
if (cmd === 'inspect') {
  const file = path.join(dir, args[1] + '.json');
  if (!fs.existsSync(file)) { process.stderr.write('Error: No such object: ' + args[1] + '\\n'); process.exit(1); }
  process.stdout.write(fs.readFileSync(file, 'utf8'));
} else if (cmd === 'info') {
  process.stdout.write('/');
} else if (cmd === 'run' && args.includes('-d')) {
  // Starting the replacement container ends the restart loop, as it does on a real host.
  fs.rmSync(path.join(dir, 'restarting'), { force: true });
} else if (cmd === 'exec' && fs.existsSync(path.join(dir, 'restarting'))) {
  process.stderr.write('Error response from daemon: Container is restarting, wait until the container is running\\n'); process.exit(1);
} else if ((cmd === 'exec' || cmd === 'run') && args.includes('cat')) {
  process.stdout.write(fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8'));
} else if (cmd === 'image' && sub === 'inspect' && args.includes('--format')) {
  const ids = JSON.parse(fs.readFileSync(path.join(dir, 'image-ids.json'), 'utf8'));
  const ref = args[args.length - 1];
  if (!(ref in ids)) process.exit(1);
  process.stdout.write(ids[ref] + '\\n');
} else if (cmd === 'image' && sub === 'inspect' && args[2] === 'tug:rollback' && !fs.existsSync(path.join(dir, 'rollback-image'))) {
  process.exit(1);
}
`;
/** An ssh that runs the remote script locally, so the real scripts execute against the fake docker. */
const FAKE_SSH = `#!/bin/sh
printf '%s\\n' "$2" >> "$FAKE_DIR/ssh-targets.log"
exec sh -c "$3"
`;

const OLD_IMAGE = 'ghcr.io/wpelevator/tug:1.2.0';
const containerJson = JSON.stringify([
  {
    Image: 'sha256:oldimage',
    Config: {
      Image: OLD_IMAGE,
      Env: ['TUG_CONTROL_URL=https://control.test:9443', 'TUG_EXTRA_SANS=a.example.com,10.0.0.5'],
    },
    HostConfig: { PortBindings: { '8443/tcp': [{ HostPort: '9443' }] } },
  },
]);

async function withHost(
  run: (ctx: {
    dir: string;
    upgrade: (...args: string[]) => Promise<{ code: number; stderr: string; stdout: string }>;
    calls: () => Promise<string[]>;
  }) => Promise<void>,
  { installed = true, config = 'controlSsh: ops@control.test\n' } = {},
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-upgrade-'));
  try {
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
    await fs.writeFile(path.join(bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
    const key = path.join(dir, 'ca.key');
    const ca = spawnSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        key,
        '-out',
        path.join(dir, 'ca.crt'),
        '-subj',
        '/CN=test-ca',
        '-days',
        '2',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(ca.status, 0, `openssl should create a test CA: ${ca.stderr}`);
    if (installed) await fs.writeFile(path.join(dir, 'tug-control-control-1.json'), containerJson);
    // The image IDs the host holds: the running container's, and nothing else unless a test adds it.
    await fs.writeFile(
      path.join(dir, 'image-ids.json'),
      JSON.stringify({ [OLD_IMAGE]: 'sha256:oldimage' }),
    );
    await fs.writeFile(path.join(dir, 'tug.yml'), config);
    await fs.writeFile(path.join(dir, 'calls.log'), '');
    const upgrade = async (...args: string[]) => {
      try {
        const { stdout, stderr } = await execCli(['control', 'upgrade', ...args], {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            FAKE_DIR: dir,
            TUG_CONFIG: 'tug.yml',
          },
        });
        return { code: 0, stdout, stderr };
      } catch (e) {
        const err = e as { code: number; stdout: string; stderr: string };
        return { code: err.code, stdout: err.stdout, stderr: err.stderr };
      }
    };
    await run({
      dir,
      upgrade,
      calls: async () =>
        (await fs.readFile(path.join(dir, 'calls.log'), 'utf8')).split('\n').filter(Boolean),
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('control upgrade keeps the running bindings, URL and extra names and tags the old image first', async () => {
  await withHost(async ({ dir, upgrade, calls }) => {
    const inspected = JSON.parse(containerJson);
    inspected[0].HostConfig.PortBindings = {
      '8443/tcp': [
        { HostIp: '127.0.0.1', HostPort: '9443' },
        { HostIp: '::1', HostPort: '9443' },
      ],
    };
    await fs.writeFile(path.join(dir, 'tug-control-control-1.json'), JSON.stringify(inspected));
    const result = await upgrade('--to', '9.9.9', '--yes');
    assert.equal(result.code, 0, `the upgrade should succeed: ${result.stderr}`);
    const log = await calls();
    const tag = log.findIndex((l) => l === 'tag sha256:oldimage tug:rollback');
    const run = log.findIndex((l) => l.startsWith('run -d --name tug-control-control-1'));
    assert.ok(
      tag >= 0,
      `the previous image should be tagged as the rollback image:\n${log.join('\n')}`,
    );
    assert.ok(run > tag, 'the old image should be tagged before the container is replaced');
    const runLine = log[run];
    assert.match(
      runLine,
      /-p 127\.0\.0\.1:9443:8443 -p \[::1\]:9443:8443/,
      'both effective loopback bindings survive the upgrade',
    );
    assert.doesNotMatch(runLine, /-p 9443:8443/, 'the upgrade does not add a wildcard binding');
    assert.doesNotMatch(
      result.stderr,
      /published on every interface/,
      'a control bound to chosen addresses gets no all-interfaces note',
    );
    assert.match(
      runLine,
      /-e TUG_CONTROL_URL=https:\/\/control\.test:9443/,
      'the advertised URL should be kept',
    );
    assert.match(
      runLine,
      /-e TUG_EXTRA_SANS=a\.example\.com,10\.0\.0\.5/,
      'the extra names should be kept',
    );
    assert.match(
      runLine,
      /ghcr\.io\/wpelevator\/tug:9\.9\.9 control$/,
      'the container should run the requested version',
    );
    assert.match(
      result.stderr,
      /1\.2\.0 -> ghcr\.io\/wpelevator\/tug:9\.9\.9/,
      'the plan should show the image change',
    );
  });
});

test('the control upgrade plan notes a control published on every interface and keeps it so', async () => {
  await withHost(async ({ upgrade, calls }) => {
    const result = await upgrade('--to', '9.9.9', '--yes');
    assert.equal(result.code, 0, `the upgrade should succeed: ${result.stderr}`);
    assert.match(
      result.stderr,
      /published on every interface; `tug control setup --bind <address>` limits it/,
      'the plan should say that control listens on every interface and how to narrow it',
    );
    assert.ok(
      (await calls()).some((l) => l.startsWith('run -d') && l.includes('-p 9443:8443 ')),
      'an upgrade never changes the binding, not even a wildcard one',
    );
  });
});

test('control upgrade does nothing when the image already runs, unless forced', async () => {
  await withHost(async ({ upgrade, calls }) => {
    const result = await upgrade('--image', OLD_IMAGE, '--yes');
    assert.equal(result.code, 0, `a no-op upgrade should succeed: ${result.stderr}`);
    assert.match(result.stderr, /nothing to do/, 'the no-op should be explained');
    assert.ok(
      !(await calls()).some((l) => l.startsWith('run -d')),
      'the container should not be recreated when it already runs the image',
    );
    await upgrade('--image', OLD_IMAGE, '--force', '--yes');
    assert.ok(
      (await calls()).some((l) => l.startsWith('run -d --name tug-control-control-1')),
      '--force should recreate the container',
    );
  });
});

test('a repeated upgrade to a rebuilt local tag is a no-op and leaves tug:rollback alone', async () => {
  await withHost(async ({ dir, upgrade, calls }) => {
    // The container was created from the build-id tag; `tug:local` names the same image ID.
    const inspected = JSON.parse(containerJson);
    inspected[0].Image = 'sha256:new';
    inspected[0].Config.Image = 'tug:local-new';
    await fs.writeFile(path.join(dir, 'tug-control-control-1.json'), JSON.stringify(inspected));
    await fs.writeFile(
      path.join(dir, 'image-ids.json'),
      JSON.stringify({ 'tug:local': 'sha256:new', 'tug:local-new': 'sha256:new' }),
    );
    const result = await upgrade('--image', 'tug:local', '--yes');
    assert.equal(result.code, 0, `the repeat should succeed: ${result.stderr}`);
    assert.match(
      result.stderr,
      /nothing to do/,
      'the same image ID is the same image, whatever the tag',
    );
    assert.ok(
      !(await calls()).some((l) => /^(?:run -d|tag) /.test(l)),
      'the container is not recreated and tug:rollback is not moved onto the image it already holds',
    );
  });
});

test('an upgrade to a different image keeps the running image as tug:rollback', async () => {
  await withHost(async ({ dir, upgrade, calls }) => {
    await fs.writeFile(
      path.join(dir, 'image-ids.json'),
      JSON.stringify({
        [OLD_IMAGE]: 'sha256:oldimage',
        'ghcr.io/wpelevator/tug:1.3.0': 'sha256:newer',
      }),
    );
    const result = await upgrade('--image', 'ghcr.io/wpelevator/tug:1.3.0', '--yes');
    assert.equal(result.code, 0, `the upgrade should succeed: ${result.stderr}`);
    assert.ok(
      (await calls()).includes('tag sha256:oldimage tug:rollback'),
      'the image that was running is kept under tug:rollback before it is replaced',
    );
  });
});

test('a forced recreate onto the image already running does not move tug:rollback', async () => {
  await withHost(async ({ upgrade, calls }) => {
    const result = await upgrade('--image', OLD_IMAGE, '--force', '--yes');
    assert.equal(result.code, 0, `the forced recreate should succeed: ${result.stderr}`);
    const log = await calls();
    assert.ok(
      log.some((l) => l.startsWith('run -d --name tug-control-control-1')),
      '--force recreates the container',
    );
    assert.ok(
      !log.some((l) => l.startsWith('tag ')),
      'tug:rollback must keep pointing at the image it already holds, not be moved onto the same image',
    );
  });
});

test('a forced recreate onto another tag of the running image does not move tug:rollback', async () => {
  // The name differs (tug:local names the image the container runs), the image ID does not: the tag must stay put.
  await withHost(async ({ dir, upgrade, calls }) => {
    await fs.writeFile(
      path.join(dir, 'image-ids.json'),
      JSON.stringify({ [OLD_IMAGE]: 'sha256:oldimage', 'tug:local': 'sha256:oldimage' }),
    );
    const result = await upgrade('--image', 'tug:local', '--force', '--yes');
    assert.equal(result.code, 0, `the forced recreate should succeed: ${result.stderr}`);
    const log = await calls();
    assert.ok(
      log.some((l) => l.startsWith('run -d --name tug-control-control-1')),
      '--force recreates the container',
    );
    assert.ok(
      !log.some((l) => l.startsWith('tag ')),
      'the same image under another name must not move tug:rollback, which would make the rollback a no-op',
    );
  });
});

test('control rollback works while control restart-loops, because the CA is read from the volume', async () => {
  await withHost(async ({ dir, upgrade, calls }) => {
    await fs.writeFile(path.join(dir, 'rollback-image'), '');
    await fs.writeFile(path.join(dir, 'restarting'), '');
    const result = await upgrade('--rollback', '--yes');
    assert.equal(
      result.code,
      0,
      `a rollback must not need a running container (the case it exists for): ${result.stderr}`,
    );
    assert.ok(
      (await calls()).some((l) => l.startsWith('run -d --name tug-control-control-1')),
      'the kept image is started in place of the restart loop',
    );
  });
});

test('control upgrade refuses unsupported published ports before replacing the container', async () => {
  await withHost(async ({ dir, upgrade, calls }) => {
    const inspected = JSON.parse(containerJson);
    inspected[0].HostConfig.PortBindings['9000/tcp'] = [{ HostPort: '9000' }];
    await fs.writeFile(path.join(dir, 'tug-control-control-1.json'), JSON.stringify(inspected));
    const result = await upgrade('--to', '9.9.9', '--yes');
    assert.notEqual(result.code, 0, 'an unsupported layout prevents the upgrade');
    assert.match(
      result.stderr,
      /additional container ports.*manually/,
      'the error explains how to retain the layout',
    );
    assert.ok(
      !(await calls()).some((line) => /^(?:run -d|rm|tag) /.test(line)),
      'the running container and rollback tag are untouched',
    );
  });
});

test('control upgrade --rollback runs the kept image and does not retag', async () => {
  await withHost(async ({ dir, upgrade, calls }) => {
    const missing = await upgrade('--rollback', '--yes');
    assert.notEqual(missing.code, 0, 'a rollback without a kept image should fail');
    assert.match(
      missing.stderr,
      /no tug:rollback image/,
      'the failure should say the image is missing',
    );
    await fs.writeFile(path.join(dir, 'rollback-image'), '');
    const inspected = JSON.parse(containerJson);
    inspected[0].HostConfig.PortBindings['8443/tcp'][0].HostIp = '127.0.0.1';
    await fs.writeFile(path.join(dir, 'tug-control-control-1.json'), JSON.stringify(inspected));
    const result = await upgrade('--rollback', '--yes');
    assert.equal(result.code, 0, `the rollback should succeed: ${result.stderr}`);
    const log = await calls();
    assert.match(
      log.find((l) => l.startsWith('run -d ')) ?? '',
      /-p 127\.0\.0\.1:9443:8443/,
      'rollback keeps the explicit host binding',
    );
    assert.ok(
      log.some((l) => /^run -d .* tug:rollback control$/.test(l)),
      'control should be started from tug:rollback',
    );
    assert.ok(
      !log.some((l) => l.startsWith('tag ')),
      'a rollback should not overwrite the rollback tag',
    );
    assert.match(result.stderr, /database/, 'the plan should warn about a migrated database');
  });
});

test('control upgrade needs a host and an existing installation', async () => {
  await withHost(
    async ({ upgrade }) => {
      const result = await upgrade('--yes');
      assert.notEqual(result.code, 0, 'no host should fail');
      assert.match(result.stderr, /set controlSsh in/, 'the failure should name the config key');
    },
    { config: 'project: site\n' },
  );
  await withHost(
    async ({ upgrade, calls }) => {
      const result = await upgrade('--to', '9.9.9', '--yes');
      assert.notEqual(result.code, 0, 'a host without control should fail');
      assert.match(result.stderr, /tug control setup/, 'the failure should point at setup');
      assert.ok(!(await calls()).some((l) => l.startsWith('run -d')), 'nothing should be started');
    },
    { installed: false },
  );
});

test('tug upgrade needs controlSsh before it touches anything', async () => {
  await withHost(
    async ({ dir, calls }) => {
      const result = await execCli(['upgrade', '--yes'], {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
          FAKE_DIR: dir,
          TUG_CONFIG: 'tug.yml',
        },
      }).then(
        () => ({ code: 0, stderr: '' }),
        (e: { code: number; stderr: string }) => ({ code: e.code, stderr: e.stderr }),
      );
      assert.notEqual(result.code, 0, 'upgrade without a control host should fail');
      assert.match(result.stderr, /needs controlSsh/, 'the failure should name the config key');
      assert.deepEqual(
        await calls(),
        [],
        'no host command should run before the config is complete',
      );
    },
    { config: 'project: site\n' },
  );
});

test('control setup over an existing control says which of its settings the run changes', async () => {
  await withHost(async ({ dir }) => {
    // The fake ssh runs the address probe locally: give it a host with one private address that control.test names.
    await fs.writeFile(
      path.join(dir, 'bin', 'ip'),
      "#!/bin/sh\necho '2: eth0    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0'\n",
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(dir, 'bin', 'getent'),
      '#!/bin/sh\necho "10.0.0.5        STREAM $2"\n',
      { mode: 0o755 },
    );
    const setup = (...args: string[]) =>
      execCli(
        [
          'control',
          'setup',
          'ops@control.test',
          '--yes',
          '--no-import',
          '--credential-out',
          path.join(dir, 'out.json'),
          ...args,
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
            FAKE_DIR: dir,
            TUG_CONFIG: 'tug.yml',
          },
        },
      ).then(
        () => '',
        // The fake docker issues no credential, so setup fails after the install; the note comes before that.
        (e: { stderr: string }) => e.stderr,
      );
    const changed = await setup('--control-url', 'https://control.test:9443');
    assert.match(
      changed,
      /already installed on ops@control\.test.*bindings 9443:8443 -> 10\.0\.0\.5:8443:8443.*extra names \[a\.example\.com, 10\.0\.0\.5\] -> \[\].*tug control upgrade/s,
      'setup should name the binding and extra names a rerun changes; an all-interfaces binding narrows to the URL address',
    );
    assert.match(
      changed,
      /mTLS port: +10\.0\.0\.5:8443:8443 \(private\), the control URL's address on ops@control\.test/,
      'the plan should name the bound address, that it is private, and why it was chosen',
    );
    // From here the running control is bound to its private address, as setup leaves it.
    const bound = JSON.parse(containerJson);
    bound[0].HostConfig.PortBindings = { '8443/tcp': [{ HostIp: '10.0.0.5', HostPort: '9443' }] };
    await fs.writeFile(path.join(dir, 'tug-control-control-1.json'), JSON.stringify(bound));
    const same = await setup(
      '--port',
      '9443',
      '--extra-san',
      'a.example.com,10.0.0.5',
      '--control-url',
      'https://control.test:9443',
    );
    assert.doesNotMatch(
      same,
      /already installed/,
      'a rerun with the same settings needs no warning',
    );
    assert.match(
      same,
      /mTLS port: +10\.0\.0\.5:9443:8443 \(private\), kept from the running control/,
      'a rerun without --bind keeps the address the running control is bound to',
    );
    const widened = await setup(
      '--port',
      '9443',
      '--extra-san',
      'a.example.com,10.0.0.5',
      '--control-url',
      'https://control.test:9443',
      '--bind',
      '0.0.0.0',
    );
    assert.match(
      widened,
      /bindings 10\.0\.0\.5:9443:8443 -> 0\.0\.0\.0:9443:8443/,
      'an explicit --bind replaces the kept binding, and the note says so',
    );
    assert.match(
      widened,
      /control will be reachable on 0\.0\.0\.0:9443:8443 from anywhere/,
      'publishing on every interface is called out before the plan',
    );
  });
});
