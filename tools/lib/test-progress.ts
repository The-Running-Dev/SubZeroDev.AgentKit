// Preloaded into each test file by tools/test-runner.ts. node:test hands a reporter nothing while
// synchronous tests are running, so a file that hits the time limit would report no test however far
// it got (#686). This hook writes each test's name the moment it finishes, synchronously.

import { appendFileSync } from 'node:fs';
import { afterEach } from 'node:test';
import { PROGRESS_ENV } from './test-run.ts';

const progress = process.env[PROGRESS_ENV];
if (progress) {
  // A process the test starts is not this file.
  delete process.env[PROGRESS_ENV];
  afterEach(context => appendFileSync(progress, JSON.stringify(context.name) + '\n'));
}
