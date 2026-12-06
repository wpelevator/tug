#!/usr/bin/env node
import { nodeFloorError } from './cli/node-floor.ts';

// Before the CLI loads: an older Node fails later with an obscure TLS error instead.
const refused = nodeFloorError(process.versions);
if (refused) {
  console.error(`error: ${refused}`);
  process.exit(1);
}
const { runCli } = await import('./cli/program.ts');
process.exitCode = await runCli(process.argv.slice(2));
