import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('offline consumer handles replay and lost acknowledgements (synthetic)', t => {
  const cwd = fileURLToPath(new URL('../examples/blackboard-aceptacion/', import.meta.url));
  const result = spawnSync('python3', ['-E', '-s', '-B', '-m', 'unittest', '-v', 'test_consumidor'], {
    cwd, encoding: 'utf8', timeout: 60_000,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' && !process.env.CI) {
    return t.skip('Python 3 is required for the optional offline example');
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
