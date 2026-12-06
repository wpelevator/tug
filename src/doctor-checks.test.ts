import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nodeChecks } from './agent/doctor-checks.ts';
import { connectionChecks, localChecks } from './cli/doctor-checks.ts';
import { controlChecks } from './control/doctor-checks.ts';

const SRC = path.dirname(fileURLToPath(import.meta.url));
/** The list that runs each kind of check, and the file that holds it. */
const LISTS = {
  local: { list: localChecks, file: 'src/cli/doctor-checks.ts' },
  connection: { list: connectionChecks, file: 'src/cli/doctor-checks.ts' },
  control: { list: controlChecks, file: 'src/control/doctor-checks.ts' },
  node: { list: nodeChecks, file: 'src/agent/doctor-checks.ts' },
} satisfies Record<string, { list: readonly object[]; file: string }>;
const ROLE_KIND: Record<string, keyof typeof LISTS> = {
  cli: 'local',
  control: 'control',
  agent: 'node',
};

/**
 * Every doctor check a role module exports, found by shape rather than by its type annotation: an object with a
 * string `name` and a `run` function, or an `explain` function for a connection check. Only modules that mention a
 * doctor check type are imported.
 */
async function exportedChecks(): Promise<
  { file: string; exportName: string; kind: keyof typeof LISTS; check: { name: string } }[]
> {
  const found = [];
  for (const entry of fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const role = ROLE_KIND[entry.split(path.sep)[0]!];
    if (!role || !entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
    if (!fs.readFileSync(path.join(SRC, entry), 'utf8').includes('DoctorCheck')) continue;
    const mod = (await import(pathToFileURL(path.join(SRC, entry)).href)) as Record<
      string,
      unknown
    >;
    for (const [exportName, value] of Object.entries(mod)) {
      const check = value as { name?: unknown; run?: unknown; explain?: unknown } | null;
      if (typeof check !== 'object' || check === null || typeof check.name !== 'string') continue;
      if (typeof check.explain === 'function')
        found.push({
          file: entry,
          exportName,
          kind: 'connection' as const,
          check: check as { name: string },
        });
      else if (typeof check.run === 'function')
        found.push({ file: entry, exportName, kind: role, check: check as { name: string } });
    }
  }
  return found;
}

test('every exported doctor check is in the list that runs checks of its kind', async () => {
  const exported = await exportedChecks();
  for (const { file, exportName, kind, check } of exported) {
    const { list, file: listFile } = LISTS[kind];
    assert.ok(
      (list as readonly object[]).includes(check),
      `doctor runs ${exportName} (${check.name}) from src/${file}: add it to ${listFile}`,
    );
  }
  assert.equal(
    exported.length,
    Object.values(LISTS).reduce((n, { list }) => n + list.length, 0),
    'every listed check is exported from a role module, so the scan above sees it',
  );
});

test('each side runs its checks in the documented report order with unique names', () => {
  const names = (list: readonly { name: string }[]) => list.map((c) => c.name);
  assert.deepEqual(names(localChecks), ['node', 'docker', 'key_exchange'], 'local check order');
  assert.deepEqual(
    names(connectionChecks),
    ['control_connection', 'control_server_cert'],
    'a runtime limit is explained before a CA mismatch',
  );
  assert.deepEqual(
    names(controlChecks),
    [
      'sqlite',
      'certificates',
      'nodes',
      'master_key',
      'docker',
      'ingress',
      'ingress_ports',
      'resources',
    ],
    'control check order',
  );
  assert.deepEqual(
    names(nodeChecks),
    ['docker.info', 'docker.version', 'ingress.caddy', 'ports.public', 'host.resources'],
    'node check order',
  );
  for (const [kind, { list }] of Object.entries(LISTS))
    assert.equal(new Set(names(list)).size, list.length, `${kind} check names are unique`);
});
