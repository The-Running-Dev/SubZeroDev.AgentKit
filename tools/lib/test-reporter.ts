// A node:test reporter that writes one JSON line per finished test or suite, for
// tools/test-runner.ts to account. The runner tags each line with the file it started, so the
// line carries only the kind and whether it was a suite.

interface ReporterEvent {
  type: string;
  data?: { skip?: unknown; todo?: unknown; details?: { type?: string; error?: { failureType?: string } } };
}

export default async function* reporter(source: AsyncIterable<ReporterEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const data = event.data ?? {};
    const suite = data.details?.type === 'suite';
    let kind: 'pass' | 'fail' | 'skip' | 'cancel';
    // A todo test never fails the run, whether it passed or not.
    if (data.skip || data.todo) kind = 'skip';
    else if (event.type === 'test:pass') kind = 'pass';
    else kind = data.details?.error?.failureType === 'cancelledByParent' ? 'cancel' : 'fail';
    yield JSON.stringify({ Kind: kind, Suite: suite }) + '\n';
  }
}
