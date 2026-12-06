import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  chooseControlBindings,
  hostProbeScript,
  noBindingMessage,
  parseHostProbe,
} from './control-bind.ts';
import type { BindingInput, HostProbe } from './control-bind.ts';

const exec = promisify(execFile);

const PROBE_OUTPUT = [
  '#tug-addresses',
  '2: eth0    inet 203.0.113.10/24 brd 203.0.113.255 scope global eth0\\       valid_lft forever',
  '2: eth0    inet6 2001:DB8::10/64 scope global \\       valid_lft forever',
  '3: eth1    inet 10.0.0.5/16 brd 10.0.255.255 scope global eth1',
  '4: tailscale0    inet 100.101.1.2/32 scope global tailscale0',
  '5: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0',
  '6: br-0123456789ab    inet 172.18.0.1/16 scope global br-0123456789ab',
  '#tug-resolved',
  '203.0.113.10',
  '2001:db8::10',
  'not-an-ip',
].join('\n');

const probe = parseHostProbe(PROBE_OUTPUT);

const input = (over: Partial<BindingInput>): BindingInput => ({
  controlUrl: 'https://control.example.com:8443',
  port: 8443,
  explicit: [],
  probe,
  ...over,
});

test('the host probe lists global addresses, private first, without container bridges', () => {
  assert.deepEqual(
    probe.addresses.map((a) => [a.address, a.interface, a.private]),
    [
      ['10.0.0.5', 'eth1', true],
      ['100.101.1.2', 'tailscale0', true],
      ['203.0.113.10', 'eth0', false],
      ['2001:db8::10', 'eth0', false],
    ],
    'private and overlay addresses come first, IPv6 is normalized, and Docker bridges are dropped',
  );
  assert.deepEqual(
    probe.resolved,
    ['203.0.113.10', '2001:db8::10'],
    'only IP lines of the resolution are kept',
  );
  assert.deepEqual(
    parseHostProbe(''),
    { addresses: [], resolved: [] },
    'a host that cannot answer yields empty lists, never a guess',
  );
});

test('the probe script resolves a name on the host and passes an IP through', async () => {
  assert.match(
    hostProbeScript('control.example.com'),
    /getent ahosts 'control\.example\.com'/,
    'a name is resolved by the control host itself',
  );
  assert.doesNotMatch(hostProbeScript('10.0.0.5'), /getent/, 'an IP literal needs no resolution');
  const { stdout } = await exec('sh', ['-c', hostProbeScript('10.0.0.5')]);
  assert.match(
    stdout,
    /#tug-addresses\n[\s\S]*#tug-resolved\n10\.0\.0\.5\n$/,
    'the script runs in plain sh and prints both sections',
  );
});

test('the control URL address on the host is bound, private or public, and said to be public', () => {
  const privateUrl = chooseControlBindings(input({ controlUrl: 'https://10.0.0.5:8443' }));
  assert.deepEqual(
    privateUrl,
    {
      kind: 'chosen',
      bindings: [{ port: 8443, hostIp: '10.0.0.5' }],
      source: 'url',
      public: false,
    },
    'a private URL address is bound and is private',
  );
  const name = chooseControlBindings(input({ port: 9443 }));
  assert.deepEqual(
    name,
    {
      kind: 'chosen',
      bindings: [
        { port: 9443, hostIp: '203.0.113.10' },
        { port: 9443, hostIp: '2001:db8::10' },
      ],
      source: 'url',
      public: true,
    },
    'a name binds every host address it resolves to there, on the published port, and is flagged public',
  );
  const v6 = chooseControlBindings(input({ controlUrl: 'https://[2001:DB8::10]:8443' }));
  assert.equal(
    v6.kind === 'chosen' && v6.bindings[0].hostIp,
    '2001:db8::10',
    'a bracketed IPv6 URL matches the host address',
  );
});

test('a URL address the host does not have asks instead of publishing everywhere', () => {
  for (const controlUrl of [
    'https://198.51.100.20:8443', // a NAT or elastic IP
    'https://127.0.0.1:18082', // the operator's end of an SSH tunnel
    'https://unresolvable.example:8443',
  ]) {
    const choice = chooseControlBindings(input({ controlUrl, probe: { ...probe, resolved: [] } }));
    assert.equal(choice.kind, 'ask', `${controlUrl} needs a choice`);
    assert.equal(
      choice.kind === 'ask' && choice.candidates[0].address,
      '10.0.0.5',
      'the first offered address is a private one',
    );
  }
  const message = noBindingMessage('https://198.51.100.20:8443', probe.addresses);
  assert.match(
    message,
    /--bind 10\.0\.0\.5 .*--bind 0\.0\.0\.0/,
    'the message suggests the private address and names the explicit public choice',
  );
  assert.match(
    noBindingMessage('https://198.51.100.20:8443', []),
    /did not list its addresses.*--bind <address>/,
    'a host that cannot list its addresses still gets the flags',
  );
});

test('--bind wins, is checked against the host, and 0.0.0.0 is the explicit public choice', () => {
  assert.deepEqual(
    chooseControlBindings(input({ explicit: ['10.0.0.5'] })),
    {
      kind: 'chosen',
      bindings: [{ port: 8443, hostIp: '10.0.0.5' }],
      source: 'bind',
      public: false,
    },
    'an explicit private address wins over the URL address',
  );
  const wildcard = chooseControlBindings(input({ explicit: ['0.0.0.0'] }));
  assert.equal(wildcard.kind === 'chosen' && wildcard.public, true, '0.0.0.0 counts as public');
  const v6wild = chooseControlBindings(input({ explicit: ['::'] }));
  assert.equal(v6wild.kind === 'chosen' && v6wild.public, true, ':: counts as public');
  const loop = chooseControlBindings(input({ explicit: ['127.0.0.1'] }));
  assert.equal(
    loop.kind === 'chosen' && loop.bindings[0].hostIp,
    '127.0.0.1',
    'loopback is accepted for a single host reached through a tunnel',
  );
  const both = chooseControlBindings(input({ explicit: ['10.0.0.5', '100.101.1.2', '10.0.0.5'] }));
  assert.equal(
    both.kind === 'chosen' && both.bindings.length,
    2,
    'several addresses are bound once each',
  );
  assert.throws(
    () => chooseControlBindings(input({ explicit: ['10.9.9.9'] })),
    /--bind 10\.9\.9\.9 is not an address of the control host/,
    'an address the host does not have is refused before Docker fails on it',
  );
  assert.throws(
    () => chooseControlBindings(input({ explicit: ['control.example.com'] })),
    /is not an IP address/,
    'a name is refused: Docker binds addresses',
  );
  assert.throws(
    () => chooseControlBindings(input({ explicit: ['0.0.0.0', '10.0.0.5'] })),
    /mixes a wildcard/,
    'a wildcard with specific addresses is refused',
  );
  const unknownHost: HostProbe = { addresses: [], resolved: [] };
  assert.equal(
    chooseControlBindings(input({ explicit: ['10.9.9.9'], probe: unknownHost })).kind,
    'chosen',
    'when the host cannot list its addresses an explicit address is trusted',
  );
});

test('a rerun keeps a chosen binding and re-derives an all-interfaces one', () => {
  const existing = (hostIp?: string, controlUrl = 'https://control.example.com:8443') => ({
    controlUrl,
    bindings: [{ port: 8443, ...(hostIp ? { hostIp } : {}) }],
  });
  assert.deepEqual(
    chooseControlBindings(input({ existing: existing('100.101.1.2'), port: 9443 })),
    {
      kind: 'chosen',
      bindings: [{ port: 9443, hostIp: '100.101.1.2' }],
      source: 'kept',
      public: false,
    },
    'the running address is kept, and only the port follows --port',
  );
  assert.deepEqual(
    chooseControlBindings(input({ existing: existing('0.0.0.0') })),
    { kind: 'chosen', bindings: [{ port: 8443, hostIp: '0.0.0.0' }], source: 'kept', public: true },
    'an explicit 0.0.0.0 binding is a choice and is kept, and still flagged public',
  );
  const legacy = chooseControlBindings(input({ existing: existing() }));
  assert.equal(
    legacy.kind === 'chosen' && legacy.source,
    'url',
    'a binding without a host IP predates the choice and is derived again',
  );
  const moved = chooseControlBindings(
    input({ existing: existing('100.101.1.2', 'https://old.example.com:8443') }),
  );
  assert.equal(moved.kind === 'chosen' && moved.source, 'url', 'a new control URL derives again');
  const gone = chooseControlBindings(input({ existing: existing('10.1.1.1') }));
  assert.equal(
    gone.kind === 'chosen' && gone.source,
    'url',
    'an address the host no longer has is not kept',
  );
  const replaced = chooseControlBindings(
    input({ existing: existing('100.101.1.2'), explicit: ['10.0.0.5'] }),
  );
  assert.equal(
    replaced.kind === 'chosen' && replaced.source,
    'bind',
    '--bind replaces a kept binding',
  );
});
