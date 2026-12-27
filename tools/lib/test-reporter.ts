// A node:test reporter that writes one JSON line per finished test or suite, for
// tools/test-runner.ts to account. The runner tags each line with the file it started, so the
// line carries only the kind and whether it was a suite. A last `done` line, written on the root
// plan that node:test reports once every test has run, tells a file that exited partway through its
// tests from one that finished.

import { writeFileSync } from 'node:fs';
import { STARTED_ENV } from './test-run.ts';

// The marker file the runner names for this file. node:test loads its reporters before it runs the
// first test, so the marker tells a file that started testing from one that never did, even when
// process.exit drops every line reported so far (#613). The hook in test-progress.ts starts node:test
// in every file, so a file with no test also writes it, and is told apart by its `done` line.
const marker = process.env[STARTED_ENV];
if (marker) {
  writeFileSync(marker, '');
  // A process the test starts is not this file.
  delete process.env[STARTED_ENV];
}

interface ReporterEvent {
  type: string;
  data?: { nesting?: number; skip?: unknown; todo?: unknown; details?: { type?: string; error?: { failureType?: string } } };
}

export default async function* reporter(source: AsyncIterable<ReporterEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    const data = event.data ?? {};
    if (event.type === 'test:plan' && data.nesting === 0) {
      yield JSON.stringify({ Kind: 'done' }) + '\n';
      continue;
    }
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const suite = data.details?.type === 'suite';
    let kind: 'pass' | 'fail' | 'skip' | 'cancel';
    // A todo test never fails the run, whether it passed or not.
    if (data.skip || data.todo) kind = 'skip';
    else if (event.type === 'test:pass') kind = 'pass';
    else kind = data.details?.error?.failureType === 'cancelledByParent' ? 'cancel' : 'fail';
    yield JSON.stringify({ Kind: kind, Suite: suite }) + '\n';
  }
}
