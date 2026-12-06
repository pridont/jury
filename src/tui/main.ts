import * as fs from 'node:fs/promises';
import { findRepo, stateDir, type Repo } from '../git/repo.js';
import { run, runOk } from '../util/exec.js';
import type { ReviewSpec } from '../model/types.js';
import { notifyFile, pidFile, runApp } from './app.js';
import { rememberAgent, rexCommand } from './agent.js';

const USAGE = `jury — read a change in the order it should be read, in the terminal.

  jury                 review the working tree (uncommitted changes, new files included)
  jury --staged        review staged changes
  jury BASE...HEAD     review a branch against its merge base (BASE..HEAD for a plain diff)
  jury REV             review one commit against its parent
  jury notify [DIR]    the code changed (an agent finished a turn): every open jury re-reads
                       it, and notes sent with \`a\` go to the pane notify was run from.
                       DIR defaults to \`cwd\` from JSON on stdin, then the current directory
    --open             also open a jury beside the caller if none is open (Rex, or
                       JURY_OPEN_COMMAND)
  jury hook            the same as \`jury notify --open\`

  --no-ai              group by file only; never call the model

  JURY_SEND_COMMAND    how \`a\` delivers notes: run by the shell, notes on stdin, with the
                       agent pane's variables (TMUX_PANE, WEZTERM_PANE, …) set. Without it,
                       Rex panes are typed into, and anything else gets .git/jury/notes.md
  JURY_OPEN_COMMAND    how --open opens a pane: run by the shell with JURY_ROOT and
                       JURY_COMMAND set. Without it, Rex panes are split
  JURY_THEME           Shiki theme for code (default dark-plus)
`;

async function main(argv: string[]): Promise<void> {
  if (argv.includes('-h') || argv.includes('--help')) return void process.stdout.write(USAGE);
  if (argv[0] === 'notify') return notify(argv.slice(1));
  // The first name, kept so hooks set up with it go on working.
  if (argv[0] === 'hook') return notify(['--open', ...argv.slice(1)]);

  const repo = await findRepo(process.cwd());
  if (!repo) throw new Error('not inside a git repository');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('jury needs a terminal');

  const args = argv.filter((a) => a !== '--no-ai');
  await runApp(repo, await specFor(repo, args), { ai: !argv.includes('--no-ai') });
}

async function specFor(repo: Repo, args: string[]): Promise<ReviewSpec> {
  const [arg] = args;
  if (!arg) return { kind: 'worktree' };
  if (arg === '--staged') return { kind: 'staged' };
  const range = /^(.+?)(\.\.\.?)(.+)$/.exec(arg);
  if (range) return { kind: 'range', base: range[1]!, head: range[3]!, threeDot: range[2] === '...' };
  const sha = (await runOk('git', ['rev-parse', '--verify', `${arg}^{commit}`], { cwd: repo.root })).trim();
  const subject = (await runOk('git', ['log', '-1', '--format=%s', sha], { cwd: repo.root })).trim();
  return { kind: 'commit', sha, subject };
}

/**
 * Say the code changed: an agent finished a turn, a build wrote files, anything. Every jury
 * open on the repository re-reads it. Never fails its caller: every problem exits 0.
 *
 * The directory is the argument, else `cwd` in JSON on stdin (what Claude Code hooks send),
 * else the current one. The caller's pane is kept, so notes can be sent back to it. With
 * `--open`, a jury is opened beside the caller when none is open and there are changes.
 */
async function notify(args: string[]): Promise<void> {
  const open = args.includes('--open');
  const dir = args.find((a) => !a.startsWith('--'));
  let cwd = dir ?? process.cwd();
  if (!dir) {
    try {
      const input = JSON.parse(await readStdin()) as { cwd?: string };
      if (input.cwd) cwd = input.cwd;
    } catch {
      // Nothing on stdin, or not JSON: the current directory will do.
    }
  }
  const repo = await findRepo(cwd);
  if (!repo) return;
  await fs.mkdir(stateDir(repo), { recursive: true });
  await rememberAgent(repo, process.env).catch(() => {});
  await fs.writeFile(notifyFile(repo), String(Date.now()));
  if (!open) return;

  const pid = pidFile(repo);
  const text = await fs.readFile(pid, 'utf8').catch(() => '');
  const running = Number(text.trim());
  if (running > 0 && alive(running)) return;
  // Opened moments ago and still starting: do not open a second one.
  const stat = await fs.stat(pid).catch(() => null);
  if (text.startsWith('opening') && stat && Date.now() - stat.mtimeMs < 15_000) return;

  const status = await run('git', ['status', '--porcelain'], { cwd: repo.root, timeoutMs: 10_000 });
  if (status.code !== 0 || status.stdout.trim() === '') return;
  // Claimed before opening, so the new jury's pid, written as it starts, is never overwritten.
  await fs.writeFile(pid, 'opening');
  if (await openBeside(repo)) return;
  const now = await fs.readFile(pid, 'utf8').catch(() => '');
  if (now === 'opening') await fs.rm(pid, { force: true });
}

/**
 * Open a jury in a new pane beside the caller's: `JURY_OPEN_COMMAND` if set, with
 * `JURY_ROOT` and `JURY_COMMAND` in its environment; else Rex, when the caller is in Rex.
 */
async function openBeside(repo: Repo): Promise<boolean> {
  // This file and node by absolute path: the new pane's login shell may not have either on PATH.
  const argv = [process.execPath, process.argv[1] ?? ''];
  const command = process.env['JURY_OPEN_COMMAND'];
  if (command) {
    const [shell, flag] = process.platform === 'win32' ? ['cmd.exe', '/c'] : ['/bin/sh', '-c'];
    const env = { ...process.env, JURY_ROOT: repo.root, JURY_COMMAND: argv.map(quote).join(' ') };
    return (await run(shell, [flag, command], { cwd: repo.root, env, timeoutMs: 15_000 })).code === 0;
  }
  const block = process.env['REX_BLOCK'];
  if (!block) return false;
  const split = ['split', '-b', block, '--split=right', '--ratio', '50', '--focus=false', '--label', 'Jury', '-c', repo.root, '--', ...argv];
  return (await run(rexCommand(), split, { timeoutMs: 15_000 })).code === 0;
}

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Whether a process is running. Signal 0 checks without sending anything, on every platform. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Stdin, unless it is a terminal or says nothing for a second: a caller need not send any. */
function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    const done = () => {
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(done, 1000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      done();
    });
  });
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const quiet = process.argv[2] === 'notify' || process.argv[2] === 'hook';
  process.stderr.write(`jury: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(quiet ? 0 : 1);
});
