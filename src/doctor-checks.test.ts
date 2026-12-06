import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nodeChecks } from './agent/doctor-checks.ts';
import { connectionChecks, localChecks } from './cli/doctor-checks.ts';
import { controlChecks } from './control/doctor-checks.ts';

const SRC = path.dirname(fileURLToPath(import.meta.url));
/** Each check type, the list that runs checks of that type and the file that holds the list. */
const LISTS: Record<string, { list: readonly { name: string }[]; file: string }> = {
  LocalDoctorCheck: { list: localChecks, file: 'src/cli/doctor-checks.ts' },
  ConnectionDoctorCheck: { list: connectionChecks, file: 'src/cli/doctor-checks.ts' },
  ControlDoctorCheck: { list: controlChecks, file: 'src/control/doctor-checks.ts' },
  NodeDoctorCheck: { list: nodeChecks, file: 'src/agent/doctor-checks.ts' },
};

/** Every exported doctor check in the source, by module, export name and check type. */
function exportedChecks(): { file: string; exportName: string; type: string }[] {
  const found: { file: string; exportName: string; type: string }[] = [];
  for (const entry of fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
    const text = fs.readFileSync(path.join(SRC, entry), 'utf8');
    for (const match of text.matchAll(
      /^export const (\w+): (LocalDoctorCheck|ConnectionDoctorCheck|ControlDoctorCheck|NodeDoctorCheck) =/gm,
    ))
      found.push({ file: entry, exportName: match[1]!, type: match[2]! });
  }
  return found;
}

test('every exported doctor check is in the list that runs checks of its type', async () => {
  const exported = exportedChecks();
  for (const { file, exportName, type } of exported) {
    const mod = (await import(pathToFileURL(path.join(SRC, file)).href)) as Record<
      string,
      { name: string }
    >;
    const { list, file: listFile } = LISTS[type]!;
    assert.ok(
      list.includes(mod[exportName]!),
      `doctor runs ${exportName} (${mod[exportName]!.name}) from src/${file}: add it to ${listFile}`,
    );
  }
  assert.equal(
    exported.length,
    Object.values(LISTS).reduce((n, { list }) => n + list.length, 0),
    'each listed check is exported under its declared type, so the scan above sees it',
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
  for (const [type, { list }] of Object.entries(LISTS))
    assert.equal(new Set(names(list)).size, list.length, `${type} names are unique`);
});
