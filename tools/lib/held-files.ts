import { renameSync, rmdirSync, rmSync } from 'node:fs';

// Windows holds a file or folder for a moment after an antivirus scan, an indexer or a closing
// process touched it, and a delete or rename in that moment fails with one of these codes. Every
// delete and rename under tools/ goes through this module, which repeats the same operation until
// the hold passes or the deadline does, then throws the last error unchanged.
export const HELD_CODES: readonly string[] = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE'];
export const HELD_TIMEOUT_MS = 10_000;
export const DIRECT_MARKER = '// held-files: direct';

export interface HeldOptions {
  TimeoutMs?: number;
  Sleep?: (ms: number) => void;
  Now?: () => number;
}

const sleepSync = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const isHeld = (error: unknown) => HELD_CODES.includes((error as NodeJS.ErrnoException)?.code ?? '');

// The pause before retry n is min(50 * n, 500) ms, cut to what is left of the deadline.
export function retryHeld<T>(action: () => T, options: HeldOptions = {}): T {
  const now = options.Now ?? Date.now;
  const sleep = options.Sleep ?? sleepSync;
  const deadline = now() + (options.TimeoutMs ?? HELD_TIMEOUT_MS);
  for (let attempt = 1; ; attempt++) {
    try { return action(); }
    catch (error) {
      const left = deadline - now();
      if (!isHeld(error) || left <= 0) throw error;
      sleep(Math.min(50 * attempt, 500, left));
    }
  }
}

// Without Recursive, a folder is removed only when it is empty, as rmdirSync does.
export function removePath(path: string, options: HeldOptions & { Recursive?: boolean; Force?: boolean } = {}): void {
  const { Recursive = false, Force = false, ...held } = options;
  retryHeld(() => {
    try { rmSync(path, { recursive: Recursive, force: Force }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_FS_EISDIR') throw error;
      rmdirSync(path);
    }
  }, held);
}

// Repeats the rename only. It never removes the destination to get past a hold: on exhaustion the
// destination keeps its bytes.
export function renamePath(from: string, to: string, options: HeldOptions = {}): void {
  retryHeld(() => renameSync(from, to), options);
}

export interface Bypass { File: string; Line: number; Text: string }

const CALL = /\b(?:rmSync|renameSync|unlinkSync|rmdirSync|rm|rename|unlink|rmdir)\s*\(/;
const HELPER = /(?:^|\/)tools\/lib\/held-files\.ts$/;

// Textual: a line with a direct delete or rename call is a bypass unless it hands the call to
// retryHeld or carries DIRECT_MARKER followed by a reason. The helper itself is the one exception.
export function findBypasses(files: { Path: string; Text: string }[]): Bypass[] {
  const found: Bypass[] = [];
  for (const file of files) {
    const path = file.Path.replaceAll('\\', '/');
    if (HELPER.test(path)) continue;
    file.Text.split(/\r?\n/).forEach((line, index) => {
      if (!CALL.test(line) || line.includes('retryHeld(')) return;
      const marker = line.indexOf(DIRECT_MARKER);
      if (marker >= 0 && line.slice(marker + DIRECT_MARKER.length).trim()) return;
      found.push({ File: path, Line: index + 1, Text: line.trim() });
    });
  }
  return found;
}
