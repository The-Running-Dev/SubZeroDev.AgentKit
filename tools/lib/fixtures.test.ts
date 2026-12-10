import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { put, removeTree, temp } from './fixtures.ts';

// The retry behind removeTree is held-files.ts's, tested in held-files.test.ts (#590).
test('removeTree removes a whole folder, and a missing path without error', () => {
  const root = temp(); put(root, 'a/b/c.txt', 'x');
  removeTree(root);
  assert.equal(existsSync(root), false);
  removeTree(join(root, 'never-existed'));
});
