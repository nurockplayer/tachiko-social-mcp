import { spawn } from 'node:child_process';

// Never return stderr or raw parse errors. Either can contain conversation text.
export function run(command: string, args: string[], input = '', cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    let inputFailed = false;
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.on('error', () => reject(new Error('Could not start subprocess')));
    child.stdin.on('error', () => { inputFailed = true; });
    child.on('close', (code, signal) => {
      if (code !== 0) reject(new Error(`Subprocess ended with ${code ?? signal}`));
      else if (inputFailed) reject(new Error('Could not write to subprocess'));
      else resolve(output);
    });
    child.stdin.end(input);
  });
}
