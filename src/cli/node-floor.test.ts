import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MIN_NODE_VERSION, nodeFloorError } from './node-floor.ts';

test('the CLI floor is the engines.node of package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(
    pkg.engines.node,
    `>=${MIN_NODE_VERSION}`,
    'the startup check and engines.node must name the same version',
  );
});

test('the CLI refuses Node older than the floor with the version it found and the remedy', () => {
  for (const node of ['22.23.5', '24.18.9', '24.5.0', '18.20.0']) {
    const refused = nodeFloorError({ node });
    assert.ok(refused, `Node ${node} is older than ${MIN_NODE_VERSION} and must be refused`);
    assert.match(
      refused,
      new RegExp(`needs Node.js ${MIN_NODE_VERSION} or newer.*this is Node.js ${node}.*nodejs.org`),
      'the refusal names the floor, the running version and where to get a new one',
    );
  }
  for (const node of ['24.19.0', '24.20.1', '25.0.0', '26.14.0'])
    assert.equal(nodeFloorError({ node }), null, `Node ${node} meets the floor and runs`);
  assert.equal(
    nodeFloorError({ node: '22.0.0', bun: '1.2.0' }),
    null,
    'the standalone binary reports a Node compatibility version and is not refused by it',
  );
});
