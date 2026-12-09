// A node:test reporter that writes one JSON line per finished test or suite, for
// tools/test-runner.ts to account. The runner tags each line with the file it started, so the
// line carries only the kind and whether it was a suite. A last `done` line, written on the root
// plan that node:test reports once every test has run, tells a file that exited partway through its
// tests from one that finished.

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
