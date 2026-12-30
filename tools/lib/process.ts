import { spawnSync } from 'node:child_process';

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  found: boolean;
  // Present, and true, only when the timeout option stopped the process.
  timedOut?: boolean;
  // Present, and true, only when there is no exit status: a signal, a timeout, too much output or no such program.
  // On Windows a process ended from outside (taskkill, Stop-Process) has a status, so it is not marked.
  noStatus?: boolean;
}
export interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeout?: number;
  stdio?: 'inherit';
  windowsHide?: boolean;
  // Only for cmd.exe, whose own parser needs the command line exactly as written.
  windowsVerbatimArguments?: boolean;
}
export type Runner = (command: string, args: string[], options?: ProcessOptions) => ProcessResult;

// Always pass arguments directly. In particular, user text must never become shell syntax.
export const run: Runner = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    ...options, encoding: 'utf8', shell: false, windowsHide: options.windowsHide ?? true,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr || result.error?.message || '',
    found: (result.error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT',
    ...(result.status === null ? { noStatus: true } : {}),
    ...((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? { timedOut: true } : {}),
  };
};
