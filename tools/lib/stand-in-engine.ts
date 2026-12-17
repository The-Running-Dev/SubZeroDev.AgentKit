import { createServer } from 'node:http';

// A scripted engine, for the isolation proof and the tests. It listens on 127.0.0.1 and answers
// POST .../v1/messages with its steps in order, as a streamed reply when the request asks for one.
// Once the steps are spent it answers every further request with a short closing text.
export type StandInStep =
  | { Tool: string; Input: Record<string, unknown> } | { Text: string }
  | { Status: number; Body: string; Location?: string; Once?: boolean }
  /** Takes the request and never answers, as an engine that has hung does. */
  | { Hang: true };
export interface StandIn {
  Address: string;
  Requests: { Headers: Record<string, string>; Body: unknown; Url: string }[];
  /** Steps to answer after those it already holds, for a test that learns a path after it has started. */
  Add(...steps: StandInStep[]): void;
  Stop(): Promise<void>;
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
let counter = 0;

function message(id: string, content: unknown[], stop: string) {
  return { id, type: 'message', role: 'assistant', model: 'stand-in', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
}
function streamed(id: string, blocks: unknown[], stop: string): string {
  let out = sse('message_start', { type: 'message_start', message: { ...message(id, [], stop), stop_reason: null } });
  blocks.forEach((block, index) => {
    const b = block as { type: string; text?: string; id?: string; name?: string; input?: unknown };
    if (b.type === 'text') {
      out += sse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      out += sse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
    } else {
      out += sse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      out += sse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    out += sse('content_block_stop', { type: 'content_block_stop', index });
  });
  out += sse('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  return out + sse('message_stop', { type: 'message_stop' });
}

/** Listens on 127.0.0.1 and answers POST /v1/messages with the steps in order. */
export async function startStandIn(steps: StandInStep[]): Promise<StandIn> {
  const Requests: StandIn['Requests'] = [];
  const queue = [...steps];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = req.url ?? '';
      if (req.method !== 'POST' || !/\/v1\/messages(\?|$)/.test(url)) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}'); return; }
      let body: unknown = raw;
      try { body = JSON.parse(raw); } catch { /* kept as text */ }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(',') : String(value ?? '');
      // A reachability probe (no messages in it) is answered without using up a step, and is not a conversation request.
      const probe = !(body && typeof body === 'object' && 'messages' in body);
      if (probe) {
        const next = queue[0];
        if (next && 'Status' in next) { const reply: Record<string, string> = { 'content-type': 'application/json' }; if (next.Location) reply.location = next.Location; res.writeHead(next.Status, reply).end(next.Body); }
        else res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      Requests.push({ Headers: headers, Body: body, Url: url });
      // An error step keeps answering, as an engine that is down does, unless it is marked Once.
      // The client now and then asks for a summary of the conversation (its last message tells the engine not to call tools); that is not a turn, so it takes no step.
      const summary = JSON.stringify((body as { messages: unknown[] }).messages.at(-1)).includes('Do NOT call any tools. Respond with plain text only');
      const step: StandInStep | undefined = summary ? { Text: '<analysis>The work so far was a series of refused commands.</analysis><summary>The task is under way; nothing has changed yet and every command so far was refused.</summary>' } : queue[0] && 'Status' in queue[0] && !queue[0].Once ? queue[0] : queue.shift();
      const id = `msg_${++counter}`;
      if (step && 'Status' in step) {
        const reply: Record<string, string> = { 'content-type': 'application/json' };
        if (step.Location) reply.location = step.Location;
        res.writeHead(step.Status, reply).end(step.Body);
        return;
      }
      if (step && 'Hang' in step) return;
      const blocks = step && 'Tool' in step
        ? [{ type: 'tool_use', id: `toolu_${counter}`, name: step.Tool, input: step.Input }]
        : [{ type: 'text', text: step && 'Text' in step ? step.Text : 'Done.' }];
      const stop = step && 'Tool' in step ? 'tool_use' : 'end_turn';
      if ((body as { stream?: boolean } | null)?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }).end(streamed(id, blocks, stop));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message(id, blocks, stop)));
      }
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const Address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    Address, Requests, Add: (...more) => { queue.push(...more); },
    Stop: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
