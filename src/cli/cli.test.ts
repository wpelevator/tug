import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as yaml from 'js-yaml';
import * as tar from 'tar';
import { writeCredentialFile } from '../../tests/helpers.ts';
import { resolveCliConfig, integerOption } from './config.ts';
import { createLocalBuildSnapshot, createSourceArchive, prepareLocalImages } from './build.ts';
import { execCli } from '../../tests/cli-inprocess.ts';
import {
  controlPortCheck,
  ingressPortCheck,
  dockerPlatform,
  dockerRunSnippet,
  enrollmentCloudInit,
  localImageBuildArgs,
  shellQuote,
} from './install.ts';

const exec = promisify(execFile);

test('connection resolution consistently uses explicit options, then environment, then selected config', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-config-'));
  try {
    await fs.writeFile(
      path.join(dir, 'chosen.json'),
      JSON.stringify({ controlUrl: 'https://config.test', project: 'config-project' }),
    );
    await writeCredentialFile(path.join(dir, 'config-cred.json'));
    await writeCredentialFile(path.join(dir, 'env-cred.json'));
    await fs.writeFile(
      path.join(dir, 'chosen.local.json'),
      JSON.stringify({ credential: 'config-cred.json' }),
    );
    const env = {
      TUG_CONFIG: 'chosen.json',
      TUG_CONTROL_URL: 'https://env.test',
      TUG_CREDENTIAL_FILE: 'env-cred.json',
      TUG_PROJECT: 'env-project',
    };
    const explicit = await resolveCliConfig(
      { controlUrl: 'https://flag.test/', project: 'flag-project' },
      env,
      dir,
    );
    assert.equal(
      explicit.controlUrl,
      'https://flag.test',
      'explicit control URL should override environment and config and normalize trailing slash',
    );
    assert.equal(
      explicit.requestedControlUrl,
      'https://flag.test',
      'the control URL given on the command line is the one control setup advertises',
    );
    assert.equal(
      explicit.project,
      'flag-project',
      'explicit project should override environment and config',
    );
    assert.equal(
      path.basename(explicit.credentialFile!),
      'env-cred.json',
      'the environment credential should override the config credential',
    );
    const environment = await resolveCliConfig({}, env, dir);
    assert.equal(
      environment.controlUrl,
      'https://env.test',
      'environment control URL should override selected config',
    );
    assert.equal(
      environment.project,
      'env-project',
      'environment project should override selected config',
    );
    const config = await resolveCliConfig({ config: 'chosen.json' }, {}, dir);
    assert.equal(
      config.project,
      'config-project',
      'selected config should provide the project without explicit or environment values',
    );
    assert.equal(
      path.basename(config.credentialFile!),
      'config-cred.json',
      'the selected config overlay should provide the credential without an environment credential',
    );
    const fallback = await resolveCliConfig({}, {}, dir);
    assert.equal(
      fallback.controlUrl,
      'https://localhost:8443',
      'missing implicit config should use the documented local control URL',
    );
    assert.equal(
      fallback.requestedControlUrl,
      undefined,
      'the connection fallback must not become an installation default',
    );
    assert.equal(
      fallback.project,
      path
        .basename(dir)
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, ''),
      'with no config and no Compose file the project is the working directory name, never a shared default',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('invalid and explicitly missing config produce errors instead of silently selecting another control plane', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-invalid-config-'));
  try {
    await assert.rejects(
      resolveCliConfig({ config: 'missing.json' }, {}, dir),
      /Cannot read config/,
      'explicit missing config should fail before network operations',
    );
    const created = await resolveCliConfig({ config: 'missing.json' }, {}, dir, true);
    assert.equal(
      created.projectSource,
      'directory',
      'init should be able to create an explicitly selected new config file, deriving the project from the directory',
    );
    await fs.writeFile(path.join(dir, '.tug.json'), '{broken');
    await assert.rejects(
      resolveCliConfig({}, {}, dir),
      /Cannot read config/,
      'malformed default config should report an error',
    );
    await fs.writeFile(path.join(dir, '.tug.json'), '{"project":123}');
    await assert.rejects(
      resolveCliConfig({}, {}, dir),
      /project must be a nonempty single-line string/,
      'known config keys should be validated',
    );
    await fs.writeFile(path.join(dir, '.tug.json'), '{}');
    await assert.rejects(
      resolveCliConfig({ controlUrl: 'https://user:secret@control.test' }, {}, dir, true),
      /without credentials/,
      'credentials must not be accepted in the control URL',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CLI exposes flat commands and rejects malformed invocations before side effects', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-args-'));
  const env = {
    ...process.env,
    TUG_CONFIG: path.join(dir, 'missing.json'),
    TUG_CONTROL_URL: 'https://unreachable.invalid',
  };
  try {
    const { stdout } = await execCli(['--help'], { env, cwd: dir });
    for (const name of ['setup', 'control', 'node', 'secret', 'backup', 'restore', 'credential'])
      assert.match(stdout, new RegExp(`^  ${name}\\b`, 'm'), `help should list ${name}`);
    assert.doesNotMatch(
      stdout,
      /node:|secret:|volume:|control-install|node-install/,
      'help should not advertise colon or flat legacy commands',
    );
    for (const args of [
      ['status', 'typo'],
      ['node', 'install'],
      ['node-install', 'root@host'],
      ['secret-set', 'KEY'],
      ['secret:set', 'KEY'],
      ['deploy', '--no-build-upload'],
      ['control', 'setup', 'root@host', '--registry', 'registry.example'],
      ['control', 'setup', 'root@host', '--registry-auth-path', '/auth'],
      ['control', 'setup', 'root@host', '--registry-container', 'registry'],
      ['control', 'setup', 'root@host', '--mesh'],
      ['node', 'add', 'root@host', '--name', 'n1', '--registry', 'registry.example'],
      ['node', 'add', 'root@host', '--name', 'n1', '--mesh'],
      ['node', 'add', 'root@host', '--name', 'n1', '--wg-port', '51820'],
      ['node', 'register', 'n1', '--csr', 'node.csr', '--public-address', '203.0.113.7'],
      ['node', 'rotate-wg-key', 'n1'],
      ['node', 'rotate-registry-token', 'n1'],
      ['node', 'revoke-registry-token', 'n1'],
      ['deploy', '--timeout', '0'],
      ['control', 'setup', 'root@host', '--port', '65536'],
      ['node', 'enroll', '--name', 'n1', '--mesh'],
      ['node', 'enroll', '--uses', 'NaN'],
      ['events', '--limit', '501'],
      ['control', 'restore', '--snapshot', 'abcd1234'],
    ]) {
      await assert.rejects(
        execCli([...args], { env, cwd: dir }),
        (error) => {
          const stderr = (error as Error & { stderr: string }).stderr;
          assert.doesNotMatch(
            stderr,
            /Cannot read config|fetch failed|ENOENT.*(ssh|docker)/,
            `invalid ${args.join(' ')} should fail before config, API or host operations`,
          );
          return true;
        },
        `${args.join(' ')} should be rejected`,
      );
    }
    const help = await execCli(['deploy', '--help'], { env, cwd: dir });
    assert.match(
      help.stdout,
      /--config/,
      'command help should show shared connection and config options',
    );
    assert.match(
      help.stdout,
      /--build-local/,
      'deploy help should explain the application local-build flag',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('init applies global options after the command without relying on Docker or a control server', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-init-'));
  try {
    const file = path.join(dir, 'new.json');
    const source = path.join(dir, 'source-cred.json');
    await writeCredentialFile(source);
    await execCli(
      [
        'init',
        '--config',
        file,
        '--control-url',
        'https://flag.test',
        '--project',
        'flag-project',
        source,
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          HOME: dir,
          TUG_CONFIG: path.join(dir, 'ignored.json'),
          TUG_CONTROL_URL: 'https://env.test',
          TUG_PROJECT: 'env-project',
        },
      },
    );
    assert.deepEqual(
      JSON.parse(await fs.readFile(file, 'utf8')),
      { controlUrl: 'https://flag.test', project: 'flag-project' },
      'init should persist the CLI/env/config precedence used by API operations, without the token',
    );
    const overlay = JSON.parse(await fs.readFile(path.join(dir, 'new.local.json'), 'utf8'));
    assert.match(
      overlay.credential,
      /\.config\/tug\/credentials\/.+\.json$/,
      'init should point the overlay at the imported credential',
    );
    assert.equal(
      (await fs.stat(overlay.credential)).mode & 0o777,
      0o600,
      'the imported credential file must be 0600',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local build snapshots exclude credential files even when ignore rules re-include them', async () => {
  const source = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-local-source-'));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-local-snapshot-'));
  try {
    await fs.mkdir(path.join(source, 'config'));
    await fs.writeFile(path.join(source, 'Dockerfile'), 'FROM scratch\nCOPY . /app\n');
    await fs.writeFile(
      path.join(source, '.dockerignore'),
      '!config/admin.json\n!nested.credential.json\n',
    );
    await fs.writeFile(path.join(source, 'app.txt'), 'application');
    await fs.writeFile(path.join(source, 'nested.credential.json'), 'dummy credential');
    await fs.writeFile(path.join(source, 'config', 'admin.json'), 'dummy custom credential');
    await fs.writeFile(path.join(source, 'tug.local.yml'), 'dummy overlay');
    const snapshot = await createLocalBuildSnapshot(source, tmp, [
      path.join(source, 'config', 'admin.json'),
    ]);
    assert.equal(
      await fs.readFile(path.join(snapshot, 'app.txt'), 'utf8'),
      'application',
      'the local build snapshot must retain application files',
    );
    for (const name of ['nested.credential.json', 'config/admin.json', 'tug.local.yml'])
      await assert.rejects(
        fs.access(path.join(snapshot, name)),
        { code: 'ENOENT' },
        'mandatory credential exclusions must not be overridden by ignore rules',
      );
    assert.equal(
      await fs.readFile(path.join(source, 'config', 'admin.json'), 'utf8'),
      'dummy custom credential',
      'creating a snapshot must not modify the original checkout',
    );
    await assert.rejects(
      fs.access(path.join(tmp, 'source.tgz')),
      { code: 'ENOENT' },
      'the temporary source archive must be removed after extraction',
    );
  } finally {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('local application builds skip published images and produce unique file-backed upload manifests', async () => {
  const builds: { service: string; imageRef: string; push?: boolean; contextDir: string }[] = [];
  const files: string[] = [];
  const removed: string[] = [];
  const stages: string[] = [];
  const result = await prepareLocalImages(
    {
      services: {
        web: { build: '.' },
        worker: { build: { context: 'worker' } },
        cache: { image: 'redis:7' },
      },
    },
    '/source',
    '/temp',
    {
      cleanupWarning: () => {},
      nonce: () => 'unique-build',
      build: async (options) => {
        assert.equal(
          stages.at(-1),
          `Building image for ${options.service} locally`,
          'the service build stage must be visible before Docker starts',
        );
        builds.push(options);
      },
      save: async (_image, file) => {
        files.push(file);
        return {
          imageId: 'sha256:abc',
          platform: 'linux/amd64',
          sha256: 'a'.repeat(64),
          sizeBytes: 123,
        };
      },
      remove: async (imageRef) => {
        removed.push(imageRef);
      },
    },
    (message) => stages.push(message),
  );
  assert.deepEqual(
    stages,
    [
      'Building image for web locally',
      'Exporting image for web',
      'Cleaning up temporary image for web',
      'Building image for worker locally',
      'Exporting image for worker',
      'Cleaning up temporary image for worker',
    ],
    'local progress must identify build, export and cleanup for every build service only',
  );
  assert.deepEqual(
    builds.map((build) => build.service),
    ['web', 'worker'],
    'local builds should process only services declaring build',
  );
  assert.ok(
    builds.every((build) => !('push' in build) && build.contextDir === '/source'),
    'local builds should use explicit source context and never push directly',
  );
  assert.equal(
    new Set(builds.map((build) => build.imageRef)).size,
    2,
    'every service should have its own immutable temporary image tag',
  );
  assert.deepEqual(
    files,
    ['/temp/image-0.tar.gz', '/temp/image-1.tar.gz'],
    'archives should be written to caller-owned temporary files',
  );
  assert.deepEqual(
    result.map((image) => [image.service, image.field, image.sizeBytes]),
    [
      ['web', 'image-0', 123],
      ['worker', 'image-1', 123],
    ],
    'manifest entries should map each service to its uploaded archive field and exact byte size',
  );
  assert.deepEqual(
    removed,
    result.map((image) => image.imageRef),
    'each generated temporary tag should be removed after its saved archive is complete',
  );
});

test('failed local build/save still removes only generated tags without masking the original failure', async () => {
  for (const failure of ['build', 'save'] as const) {
    const removed: string[] = [];
    const warnings: string[] = [];
    await assert.rejects(
      prepareLocalImages(
        {
          services: {
            app: { image: 'user/app:keep', build: '.' },
            published: { image: 'user/published:keep' },
          },
        },
        '/source',
        '/temp',
        {
          nonce: () => 'cleanup-build',
          build: async () => {
            if (failure === 'build') throw new Error('original build failure');
          },
          save: async () => {
            throw new Error('original save failure');
          },
          remove: async (imageRef) => {
            removed.push(imageRef);
            throw new Error('cleanup failure');
          },
          cleanupWarning: (message) => {
            warnings.push(message);
          },
        },
      ),
      new RegExp(`original ${failure} failure`),
      `failed ${failure} should retain its actionable original error`,
    );
    assert.deepEqual(
      removed,
      ['tug-build/cleanup-build/image-0:local'],
      `failed ${failure} should attempt cleanup of only the generated temporary image tag`,
    );
    assert.equal(
      warnings.length,
      1,
      `failed ${failure} should report a cleanup warning when Docker refuses removal`,
    );
  }
});

test('local image builds target the host architecture, not the build lifecycle', () => {
  assert.equal(
    dockerPlatform('x86_64\n'),
    'linux/amd64',
    'an amd64 VPS needs an amd64 image even when built on arm64',
  );
  assert.equal(dockerPlatform('aarch64'), 'linux/arm64', 'an arm64 VPS needs an arm64 image');
  assert.throws(
    () => dockerPlatform('riscv64'),
    /unsupported host architecture 'riscv64'/,
    'unknown architectures fail before a build starts',
  );
  assert.deepEqual(
    localImageBuildArgs('tug:local', 'x86_64'),
    ['build', '--platform', 'linux/amd64', '-t', 'tug:local', '.'],
    'docker build receives the target platform',
  );
});

test('the control port check passes for a free port or the control container, and fails for another listener', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-portcheck-'));
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);
  const stub = async (name: string, body: string) =>
    fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const run = async (listening: boolean, controlOwnsIt: boolean) => {
    await stub(
      'ss',
      listening
        ? 'echo "LISTEN 0 4096 0.0.0.0:8080 0.0.0.0:*"'
        : 'echo "State Recv-Q Send-Q Local"',
    );
    await stub('docker', controlOwnsIt ? 'echo abc123' : 'true');
    try {
      await exec('sh', ['-c', controlPortCheck(8080)], {
        env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
      });
      return 0;
    } catch (e) {
      return (e as { code: number }).code;
    }
  };
  assert.equal(await run(false, false), 0, 'a free port passes the preflight');
  assert.equal(
    await run(true, true),
    0,
    'the port held by the existing control container passes, so control setup can upgrade in place',
  );
  assert.notEqual(
    await run(true, false),
    0,
    'a port held by anything else still fails the preflight',
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test('a control port check for one address ignores the same port on another address but not a wildcard', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-portcheck-ip-'));
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);
  const stub = async (name: string, body: string) =>
    fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  await stub('docker', 'true');
  const run = async (listener: string, hostIp: string) => {
    await stub('ss', `echo "LISTEN 0 4096 ${listener} 0.0.0.0:*"`);
    try {
      await exec('sh', ['-c', controlPortCheck(8443, hostIp)], {
        env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
      });
      return 0;
    } catch (e) {
      return (e as { code: number }).code;
    }
  };
  try {
    assert.equal(
      await run('203.0.113.10:8443', '10.0.0.5'),
      0,
      'another address on the same port does not conflict',
    );
    assert.notEqual(
      await run('10.0.0.5:8443', '10.0.0.5'),
      0,
      'the same address and port conflicts',
    );
    assert.notEqual(
      await run('0.0.0.0:8443', '10.0.0.5'),
      0,
      'an IPv4 wildcard listener conflicts',
    );
    assert.notEqual(await run('[::]:8443', '10.0.0.5'), 0, 'an IPv6 wildcard listener conflicts');
    assert.notEqual(await run('*:8443', '10.0.0.5'), 0, 'a dual-stack wildcard listener conflicts');
    assert.equal(
      await run('10.0.0.5:18443', '10.0.0.5'),
      0,
      'a port that only ends in the same digits does not conflict',
    );
    assert.notEqual(
      await run('[2001:db8::10]:8443', '2001:db8::10'),
      0,
      'an IPv6 address matches in brackets',
    );
    assert.notEqual(
      await run('203.0.113.10:8443', '0.0.0.0'),
      0,
      'a wildcard binding conflicts with any listener on the port',
    );
    assert.throws(
      () => controlPortCheck(8443, 'a.example'),
      /not an IP address/,
      'a name never reaches the shell',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the ingress port check passes for a free port, tug Caddy or the control container, and fails for another web server', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-ingresscheck-'));
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);
  const stub = async (name: string, body: string) =>
    fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const run = async (listening: boolean, owner: 'nobody' | 'caddy' | 'control') => {
    await stub(
      'ss',
      listening ? 'echo "LISTEN 0 4096 0.0.0.0:443 0.0.0.0:*"' : 'echo "State Recv-Q Send-Q Local"',
    );
    // docker ps answers only for the container that owns the port, so the filters decide what is exempt.
    await stub(
      'docker',
      `case "$*" in
  *'name=^/tug-caddy$'*) ${owner === 'caddy' ? 'echo abc123' : 'true'} ;;
  *'publish=443'*) ${owner === 'control' ? 'echo def456' : 'true'} ;;
  *) true ;;
esac`,
    );
    try {
      await exec('sh', ['-c', ingressPortCheck(443)], {
        env: { PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
      });
      return 0;
    } catch (e) {
      return (e as { code: number }).code;
    }
  };
  try {
    assert.equal(await run(false, 'nobody'), 0, 'a free port passes');
    assert.equal(
      await run(true, 'caddy'),
      0,
      "a port held by tug's own Caddy passes, so adding the node again upgrades in place",
    );
    assert.equal(await run(true, 'control'), 0, 'a port published by the control container passes');
    assert.notEqual(
      await run(true, 'nobody'),
      0,
      'a port held by another web server fails the preflight, before the agent is installed',
    );
    assert.throws(() => ingressPortCheck(0), /port must be/, 'a bad port is refused');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the agent docker run always shares the host network without extra capabilities', () => {
  const command = dockerRunSnippet('img:1', 'join-key');
  assert.match(
    command,
    /--network host /,
    'health checks dial container IPs, which a bridge-networked agent cannot reach',
  );
  assert.doesNotMatch(
    command,
    /NET_ADMIN|TUG_MESH/,
    'the agent needs host networking for health checks but no WireGuard capability or environment',
  );
});

test('shell snippets quote user values and cloud-init stops enrollment after bootstrap failure', () => {
  const image = "registry.test/image:tag'; printf injected";
  const command = dockerRunSnippet(image, 'join-key');
  assert.ok(
    command.includes(shellQuote(image)),
    'image reference should remain a single shell argument',
  );
  assert.match(
    command,
    /--network host /,
    'enrollment snippets should enable host networking for health checks',
  );
  assert.doesNotMatch(
    command,
    /--cap-add|NET_ADMIN/,
    'enrollment snippets should not grant the agent additional capabilities',
  );
  const document = enrollmentCloudInit('set -eu\nexit 20\n', command);
  const parsed = yaml.load(document) as {
    write_files: { path: string; permissions: string; content: string }[];
    runcmd: string[][];
  };
  assert.ok(
    document.startsWith('#cloud-config\n'),
    'bare-host enrollment should emit valid cloud-init user-data directly',
  );
  assert.equal(
    parsed.write_files[0].permissions,
    '0700',
    'bootstrap script should be private and executable by root',
  );
  assert.equal(
    parsed.write_files[0].content,
    'set -eu\nexit 20\n',
    'cloud-init should preserve bootstrap script contents',
  );
  assert.equal(
    parsed.runcmd[0][3],
    `sh /opt/tug/install-docker.sh && ${command}`,
    'agent startup should be conditional on successful bootstrap',
  );
});

test('numeric arguments are strict bounded integers', () => {
  assert.equal(
    integerOption('443', '--port', 1, 65535),
    443,
    'valid TCP port should retain its integer value',
  );
  for (const value of ['0', '-1', '1.5', 'NaN', '1e3', '65536'])
    assert.throws(
      () => integerOption(value, '--port', 1, 65535),
      /--port must be an integer/,
      `port ${value} should be rejected as out of range or malformed`,
    );
});

test('source upload excludes Tug credentials even with a broad Dockerfile and ignore reinclusion', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-source-'));
  const archive = path.join(os.tmpdir(), `tug-source-${path.basename(dir)}.tar.gz`);
  try {
    await fs.mkdir(path.join(dir, 'settings'));
    await fs.mkdir(path.join(dir, 'nested'));
    await fs.writeFile(path.join(dir, '.tug.json'), '{"controlUrl":"https://c.test"}');
    for (const name of ['tug.local.yml', 'nested/tug.local.json', 'nested/.tug.local.json'])
      await fs.writeFile(path.join(dir, name), 'token: secret');
    await fs.writeFile(path.join(dir, 'tug.yml'), 'project: site');
    await fs.writeFile(path.join(dir, 'nested', 'tug.json'), '{"app":"own file"}');
    await fs.writeFile(
      path.join(dir, 'settings', 'production.json'),
      '{"operatorToken":"other-secret"}',
    );
    await fs.writeFile(path.join(dir, 'nested', '.tug.json'), '{"operatorToken":"nested-secret"}');
    await fs.writeFile(path.join(dir, '.dockerignore'), '!.tug.json\n!settings/production.json\n');
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM scratch\nCOPY . .\n');
    await fs.writeFile(path.join(dir, 'app.txt'), 'public application');
    await createSourceArchive(dir, archive, [path.join(dir, 'settings', 'production.json')]);
    const entries: string[] = [];
    await tar.t({
      file: archive,
      onReadEntry: (entry) => {
        entries.push(entry.path);
      },
    });
    assert.ok(
      entries.some((entry) => entry.endsWith('app.txt')),
      'source archive should retain application files',
    );
    assert.ok(
      entries.some((entry) => entry.endsWith('Dockerfile')),
      'source archive should retain the Dockerfile',
    );
    assert.ok(
      entries.every(
        (entry) => !entry.endsWith('.tug.json') && !entry.endsWith('settings/production.json'),
      ),
      'source archive must exclude default, nested and selected Tug credential files even when re-included',
    );
    assert.ok(
      entries.every((entry) => !/(^|\/)(tug\.local\.(yml|json)|\.tug\.local\.json)$/.test(entry)),
      'source archive must exclude the token overlays at any depth',
    );
    assert.ok(
      !entries.includes('tug.yml') && !entries.includes('./tug.yml'),
      'source archive must exclude the tracked config at the context root',
    );
    assert.ok(
      entries.some((entry) => entry.endsWith('nested/tug.json')),
      'source archive should keep an application file that happens to be named tug.json below the root',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(archive, { force: true });
  }
});

test('Docker bootstrap selects the package family and Docker repository for each supported OS and rejects the rest', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-os-release-'));
  const script = path.resolve('src/templates/install-docker.sh');
  const detect = async (release: string) => {
    const file = path.join(dir, 'os-release');
    await fs.writeFile(file, release);
    return exec('/bin/sh', [script], {
      env: { ...process.env, PATH: dir, TUG_OS_RELEASE: file, TUG_BOOTSTRAP_DETECT: '1' },
    }).then(
      (result) => ({ code: 0, out: result.stdout.trim(), err: result.stderr }),
      (error: { code: number; stderr: string }) => ({
        code: error.code,
        out: '',
        err: error.stderr,
      }),
    );
  };
  try {
    const supported: [string, string, string][] = [
      ['ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n', 'apt', 'ubuntu'],
      ['ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n', 'apt', 'debian'],
      ['ID=fedora\nVERSION_ID=43\n', 'dnf', 'fedora'],
      ['ID="rhel"\nVERSION_ID="9.4"\n', 'dnf', 'rhel'],
      ['ID="rocky"\nVERSION_ID="9.5"\n', 'dnf', 'centos'],
      ['ID="almalinux"\nVERSION_ID="10.0"\n', 'dnf', 'centos'],
      ['ID="centos"\nVERSION_ID="9"\n', 'dnf', 'centos'],
    ];
    for (const [release, family, repo] of supported) {
      const result = await detect(release);
      assert.deepEqual(
        [result.code, result.out],
        [0, `${family} ${repo}`],
        `${release.split('\n')[0]} should use the ${family} bootstrap with the ${repo} Docker repository`,
      );
    }
    for (const release of [
      'ID=alpine\nVERSION_ID=3.20\n',
      'ID=ubuntu\nVERSION_CODENAME=focal\n',
      'ID=fedora\nVERSION_ID=30\n',
      'ID=rocky\nVERSION_ID="8.10"\n',
    ]) {
      const result = await detect(release);
      assert.equal(result.code, 20, `${release.split('\n')[0]} should be refused with exit 20`);
      assert.match(
        result.err,
        /Unsupported Docker bootstrap .*install Docker Engine manually/,
        'refusal should tell the operator to install Docker manually',
      );
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Docker bootstrap preserves a working installation without package-manager or privilege checks', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-existing-docker-'));
  try {
    await fs.writeFile(path.join(dir, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const script = path.resolve('src/templates/install-docker.sh');
    const result = await exec('/bin/sh', [script], { env: { ...process.env, PATH: dir } });
    assert.match(
      result.stderr,
      /already available/,
      'a working Docker Engine should skip all installation steps',
    );
    await exec('/bin/sh', ['-n', script]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/** Run the bootstrap's own retry/stage helpers (the block between its begin/end markers) with a test body. */
async function runBootstrapHelpers(body: string, env: Record<string, string> = {}) {
  const source = await fs.readFile(path.resolve('src/templates/install-docker.sh'), 'utf8');
  const helpers = /# begin helpers[^\n]*\n([\s\S]*?)# end helpers/.exec(source)?.[1];
  assert.ok(
    helpers,
    'install-docker.sh should keep its retry and stage helpers between begin/end markers',
  );
  return exec('/bin/sh', ['-c', `${helpers}\n${body}`], {
    env: { ...process.env, TUG_BOOTSTRAP_RETRY_DELAY: '0', ...env },
  }).then(
    (result) => ({ code: 0, out: result.stdout.trim(), err: result.stderr }),
    (error: { code: number; stdout: string; stderr: string }) => ({
      code: error.code,
      out: error.stdout?.trim() ?? '',
      err: error.stderr,
    }),
  );
}

test('Docker bootstrap retries a network step that fails briefly and then succeeds', async () => {
  const result = await runBootstrapHelpers(
    'calls=0; flaky() { calls=$((calls + 1)); [ "$calls" -ge 3 ]; }; retry flaky; echo "calls=$calls"',
  );
  assert.deepEqual(
    [result.code, result.out],
    [0, 'calls=3'],
    'a step that fails twice and then succeeds should be attempted three times and then succeed',
  );
  assert.match(result.err, /attempt 1 failed; retrying/, 'the log should show the first retry');
  assert.match(result.err, /attempt 2 failed; retrying/, 'the log should show the second retry');
});

test('Docker bootstrap gives up after the configured attempts and says so', async () => {
  const result = await runBootstrapHelpers('retry false', { TUG_BOOTSTRAP_RETRIES: '3' });
  assert.notEqual(result.code, 0, 'a step that never succeeds should fail the bootstrap');
  assert.match(
    result.err,
    /giving up after 3 attempts: false/,
    'the log should say how many attempts were made and which command failed',
  );
  assert.doesNotMatch(
    result.err,
    /attempt 3 failed; retrying/,
    'it should not retry past the limit',
  );
});

test('Docker bootstrap pauses longer after each failed attempt and reports the failing command status', async () => {
  const paused = await runBootstrapHelpers('sleep() { echo "slept $1"; }; retry false', {
    TUG_BOOTSTRAP_RETRY_DELAY: '5',
  });
  assert.equal(
    paused.out,
    'slept 5\nslept 10\nslept 15\nslept 20',
    'five attempts should pause 5, 10, 15 and 20 seconds between them, as the docs promise',
  );
  const status = await runBootstrapHelpers("retry sh -c 'exit 100'", {
    TUG_BOOTSTRAP_RETRIES: '2',
  });
  assert.equal(
    status.code,
    100,
    'giving up should return the failing command status, not a generic 1',
  );
});

test('Docker bootstrap sends every network step through the retry helper', async () => {
  const source = await fs.readFile(path.resolve('src/templates/install-docker.sh'), 'utf8');
  const body = source.replace(/# begin helpers[\s\S]*?# end helpers\n/, '');
  const lines = body.split('\n').filter((line) => !line.trim().startsWith('#'));
  const bare = lines.filter(
    (line) =>
      (/\bapt-get\b/.test(line) && !/^\s*aptget\(\)/.test(line)) ||
      (/\bcurl -/.test(line) && !/^\s*fetch\(\)/.test(line)) ||
      (/\bdnf install\b/.test(line) && !/\bretry dnf install\b/.test(line)),
  );
  assert.deepEqual(
    bare,
    [],
    'curl, apt-get and dnf install should only run through fetch, aptget or retry so a brief outage cannot fail the install',
  );
  for (const required of [
    'DPkg::Lock::Timeout=',
    'Acquire::Retries=',
    '--connect-timeout',
    '--max-time',
    '"$2.part"',
  ]) {
    assert.ok(
      body.includes(required),
      `the bootstrap should keep ${required} (lock wait, bounded downloads, atomic key and repo files)`,
    );
  }
  for (const name of [
    'checking for conflicting packages',
    'adding the Docker apt repository',
    'adding the Docker dnf repository',
    'installing Docker Engine',
    'starting Docker',
    'verifying Docker',
  ]) {
    assert.ok(
      body.includes(`stage '${name}'`),
      `the bootstrap should announce the stage '${name}'`,
    );
  }
});

test('Docker bootstrap names the stage that failed, and stays quiet on success and early refusals', async () => {
  const failed = await runBootstrapHelpers("stage 'installing Docker Engine'; exit 7");
  assert.equal(failed.code, 7, 'the failing stage should keep its exit status');
  assert.match(
    failed.err,
    /tug-bootstrap: failed during: installing Docker Engine \(exit 7\)/,
    'the log should name the stage that was running when the bootstrap failed',
  );
  const ok = await runBootstrapHelpers("stage 'verifying Docker'");
  assert.equal(ok.code, 0, 'a completed stage should succeed');
  assert.doesNotMatch(
    ok.err,
    /failed during/,
    'a successful bootstrap should not report a failure',
  );
  const refused = await runBootstrapHelpers('exit 20');
  assert.equal(refused.code, 20, 'an early refusal should keep exit 20');
  assert.doesNotMatch(
    refused.err,
    /failed during/,
    'a refusal before any stage already prints its own message and needs no stage line',
  );
});

test('source upload applies Docker ignore semantics and never includes credential documents', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-ignore-'));
  const archive = path.join(os.tmpdir(), `tug-ignore-${path.basename(dir)}.tar.gz`);
  try {
    for (const folder of ['private/deep', 'keep', 'nested'])
      await fs.mkdir(path.join(dir, folder), { recursive: true });
    for (const file of [
      'Dockerfile',
      'key.pem',
      'nested/other.pem',
      '.env.production',
      'private/config.json',
      'private/deep/x.json',
      'keep/a.txt',
      'keep/public.txt',
      'tug-root.credential.json',
      'nested/admin.credential.json',
    ])
      await fs.writeFile(path.join(dir, file), 'x');
    await fs.writeFile(
      path.join(dir, '.dockerignore'),
      [
        '*.pem',
        '.env*',
        'private/**',
        'keep/*',
        '!keep/public.txt',
        '!tug-root.credential.json',
      ].join('\n'),
    );
    await createSourceArchive(dir, archive, []);
    const entries: string[] = [];
    await tar.t({
      file: archive,
      onReadEntry: (entry) => {
        entries.push(entry.path.replace(/^\.\//, ''));
      },
    });
    assert.deepEqual(
      entries.filter((entry) => entry && !entry.endsWith('/')).sort(),
      ['.dockerignore', 'Dockerfile', 'keep/public.txt', 'nested/other.pem'],
      'globs, recursive patterns and negation follow .dockerignore (a root *.pem keeps nested/other.pem) and credential documents are never uploaded',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(archive, { force: true });
  }
});

test('source archive excludes a custom credential file and honours character-class ignores', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-classes-'));
  const archive = path.join(os.tmpdir(), `tug-classes-${Date.now()}.tgz`);
  try {
    await fs.mkdir(path.join(dir, 'secrets'));
    for (const file of ['admin.json', 'secrets/a.pem', 'secrets/b.pem', 'secrets/c.pem', 'app.txt'])
      await fs.writeFile(path.join(dir, file), 'x');
    await fs.writeFile(path.join(dir, '.dockerignore'), 'secrets/[ab].pem\nsecrets/[!c].key\n');
    await createSourceArchive(dir, archive, [path.join(dir, 'admin.json')]);
    const entries: string[] = [];
    await tar.t({
      file: archive,
      onReadEntry: (entry) => {
        entries.push(entry.path.replace(/^\.\//, ''));
      },
    });
    assert.deepEqual(
      entries.filter((entry) => entry && !entry.endsWith('/')).sort(),
      ['.dockerignore', 'app.txt', 'secrets/c.pem'],
      'a character class excludes a.pem and b.pem, and a credential file with a custom name is never uploaded',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(archive, { force: true });
  }
});

test('deploy summaries are one line and a compose file name is read for the project warning', async () => {
  const { formatDeployment } = await import('./commands/context.ts');
  const { composeNameSync } = await import('./project.ts');
  assert.equal(
    formatDeployment({
      deployment: { id: 'dep_1', state: 'succeeded' },
      desiredState: { project: 'rug', version: 'v2', services: { a: {}, b: {} } },
    }),
    'rug v2: deployment dep_1 succeeded, 2 services',
    'a deploy should summarize project, version, state and service count',
  );
  assert.equal(
    formatDeployment(
      {
        deployment: { id: 'dep_3', state: 'succeeded' },
        desiredState: { project: 'express', version: 'git-25bdc82f8359', services: { web: {} } },
      },
      ['dep_1'],
    ),
    'express git-25bdc82f8359: deployment dep_3 succeeded, 1 service (same label as dep_1; tell them apart by deployment id)',
    'a label shared with an earlier deployment must be called out next to the deployment id',
  );
  assert.match(
    formatDeployment({ deployment: { id: 'dep_2', state: 'failed', error_message: 'boom' } }),
    /dep_2 failed \(boom\)/,
    'a failure summary should carry the error',
  );
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tug-name-'));
  await fs.writeFile(path.join(dir, 'a.yml'), 'name: "rug"  # project\nservices: {}\n');
  await fs.writeFile(path.join(dir, 'b.yml'), 'services:\n  web:\n    name: nope\n');
  assert.equal(composeNameSync(path.join(dir, 'a.yml')), 'rug', 'a top-level name is read');
  assert.equal(composeNameSync(path.join(dir, 'b.yml')), undefined, 'nested names are ignored');
});

test('teardown stops the agent and removes Tug state, and only deletes volumes on request', async () => {
  const { teardownScript } = await import('./commands/host.ts');
  const safe = teardownScript(false);
  assert.match(safe, /docker rm -f tug-agent tug-caddy/, 'the agent and ingress are stopped');
  assert.match(
    safe,
    /docker volume rm tug-agent >\/dev\/null \|\| \{ echo [^\n]*exit 4/,
    'the agent volume holds the node key, so it is removed even without --delete-data and a failed removal fails the teardown',
  );
  assert.match(
    safe,
    /rm -rf \/etc\/tug \/var\/lib\/tug/,
    'state of a host not yet migrated is removed',
  );
  assert.ok(!safe.includes('docker volume ls'), 'project volumes are kept by default');
  assert.match(safe, /runs the control plane.*exit 3/, 'a control host is refused');
  assert.match(
    teardownScript(true),
    /docker volume ls -q --filter label=tug.project/,
    'volumes go with --delete-data',
  );
});

test('network failures name their cause instead of only "fetch failed"', async () => {
  const { describeFetchError } = await import('../errors.ts');
  const error = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  assert.equal(
    describeFetchError(error),
    'fetch failed (ECONNRESET)',
    'the system error code should follow the message',
  );
  assert.equal(
    describeFetchError(new Error('boom')),
    'boom',
    'errors without a cause pass through',
  );
});

test('node replace and node repair accept -y like node add, so scripts can share the flags', async () => {
  for (const verb of ['replace', 'repair']) {
    const { stdout } = await execCli(['node', verb, '--help']);
    assert.match(stdout, /-y, --yes/, `node ${verb} must list -y, --yes`);
  }
});
