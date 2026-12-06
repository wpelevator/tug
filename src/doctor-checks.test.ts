import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nodeChecks } from './agent/doctor-checks.ts';
import { connectionChecks, localChecks } from './cli/doctor-checks.ts';
import { controlChecks } from './control/doctor-checks.ts';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const LISTS: Record<string, readonly { name: string }[]> = {
  localDoctorChecks: localChecks,
  connectionDoctorChecks: connectionChecks,
  controlDoctorChecks: controlChecks,
  nodeDoctorChecks: nodeChecks,
};
const LIST_FILES: Record<string, string> = {
  localDoctorChecks: 'src/cli/doctor-checks.ts',
  connectionDoctorChecks: 'src/cli/doctor-checks.ts',
  controlDoctorChecks: 'src/control/doctor-checks.ts',
  nodeDoctorChecks: 'src/agent/doctor-checks.ts',
};

/** Every source module that exports doctor checks, by the export name. */
function modulesExportingChecks(): { file: string; exportName: string }[] {
  const found: { file: string; exportName: string }[] = [];
  for (const entry of fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
    const text = fs.readFileSync(path.join(SRC, entry), 'utf8');
    for (const match of text.matchAll(
      /^export const ((?:local|connection|control|node)DoctorChecks)\b/gm,
    ))
      found.push({ file: entry, exportName: match[1]! });
  }
  return found;
}

test('every module that exports doctor checks is included in the list for its side', async () => {
  const exporters = modulesExportingChecks();
  assert.ok(exporters.length >= 12, 'the scan finds the modules that define doctor checks');
  for (const { file, exportName } of exporters) {
    const mod = (await import(pathToFileURL(path.join(SRC, file)).href)) as Record<
      string,
      { name: string }[]
    >;
    for (const check of mod[exportName]!)
      assert.ok(
        LISTS[exportName]!.includes(check),
        `doctor runs the ${check.name} check from src/${file}: add its ${exportName} to ${LIST_FILES[exportName]}`,
      );
  }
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
  for (const [exportName, list] of Object.entries(LISTS))
    assert.equal(new Set(names(list)).size, list.length, `${exportName} names are unique`);
});
