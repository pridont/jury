import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { stateDir, type Repo } from '../git/repo.js';
import type { Entry } from '../model/order.js';
import type { Comment } from '../model/types.js';
import { run } from '../util/exec.js';
import { lineAt } from './draw.js';

/**
 * What terminals and multiplexers set in a pane to say which pane it is. `jury notify` keeps
 * these from the agent's side, so notes can be sent back to the pane the agent runs in.
 */
const PANE_VARIABLES = ['REX_BLOCK', 'TMUX', 'TMUX_PANE', 'WEZTERM_PANE', 'KITTY_WINDOW_ID', 'KITTY_LISTEN_ON', 'ZELLIJ_SESSION_NAME', 'ZELLIJ_PANE_ID'];

function agentFile(repo: Repo): string {
  return path.join(stateDir(repo), 'agent.json');
}

/**
 * Keep the pane variables of whoever called `jury notify`: the agent, normally. A caller with
 * none forgets the last one, rather than leave notes going to a pane the agent has left.
 */
export async function rememberAgent(repo: Repo, env: NodeJS.ProcessEnv): Promise<void> {
  const pane = Object.fromEntries(PANE_VARIABLES.filter((name) => env[name]).map((name) => [name, env[name]!]));
  if (Object.keys(pane).length === 0) return fs.rm(agentFile(repo), { force: true });
  await fs.mkdir(stateDir(repo), { recursive: true });
  await fs.writeFile(agentFile(repo), JSON.stringify({ pane, at: Date.now() }));
}

async function agentPane(repo: Repo): Promise<Record<string, string>> {
  try {
    const { pane } = JSON.parse(await fs.readFile(agentFile(repo), 'utf8')) as { pane?: Record<string, string> };
    return pane ?? {};
  } catch {
    return {};
  }
}

/**
 * The notes as one prompt: where each is, the line it is on, and what the reviewer said.
 * `what` names the change reviewed, as in "Review notes on {what}".
 */
export function formatNotes(notes: readonly Comment[], order: readonly Entry[], what: string): string {
  const parts = notes.map((note, index) => {
    const entry = order.find((e) => e.hunk.id === note.hunkId);
    if (!entry) return `${index + 1}. ${note.body}`;
    const { line } = lineAt(entry.hunk, note.offset);
    const code = entry.hunk.lines[note.offset];
    const where = `${entry.file.path}:${line}${note.side === 'old' ? ' (removed line, old numbering)' : ''}`;
    const quote = code ? `\n   > ${code}` : '';
    return `${index + 1}. ${where}, in "${entry.layer.title}"${quote}\n   ${note.body.replace(/\n/g, '\n   ')}`;
  });
  return `Review notes on ${what}, from Jury:\n\n${parts.join('\n\n')}\n\nPlease address each note.`;
}

export type Delivery = { sent: true; how: string } | { sent: false; why: string };

/**
 * Hand the notes to the agent, the first way that applies:
 *
 * 1. `JURY_SEND_COMMAND`, run by the shell with the notes on stdin and the agent's pane
 *    variables in its environment. Any terminal that can be scripted can be reached this way.
 * 2. Rex, when the agent ran in a Rex pane: typed into its prompt and submitted.
 * 3. Otherwise `.git/jury/notes.md`, for the reviewer to hand over. Not counted as sent.
 *
 * Without a known agent pane nothing is sent: jury's own pane variables must never stand in
 * for the agent's, or the notes would be typed into jury itself, as key presses.
 */
export async function deliver(repo: Repo, text: string): Promise<Delivery> {
  const pane = await agentPane(repo);
  const command = process.env['JURY_SEND_COMMAND'];
  if (command && Object.keys(pane).length > 0) {
    const [shell, flag] = process.platform === 'win32' ? ['cmd.exe', '/c'] : ['/bin/sh', '-c'];
    // Emptied, not left out: `run` lays the environment it is given over jury's own.
    const none = Object.fromEntries(PANE_VARIABLES.map((name) => [name, '']));
    const result = await run(shell, [flag, command], { cwd: repo.root, stdin: text, env: { ...none, ...pane }, timeoutMs: 15_000 });
    return result.code === 0 ? { sent: true, how: 'JURY_SEND_COMMAND' } : { sent: false, why: result.stderr.trim() || `JURY_SEND_COMMAND exited ${result.code}` };
  }
  if (pane['REX_BLOCK']) {
    const failed = await rexSend(pane['REX_BLOCK'], text);
    return failed ? { sent: false, why: failed } : { sent: true, how: 'Rex' };
  }
  const file = path.join(stateDir(repo), 'notes.md');
  await fs.mkdir(stateDir(repo), { recursive: true });
  await fs.writeFile(file, text);
  const why = Object.keys(pane).length === 0 ? "the agent's pane is not known (jury notify records it)" : "no way to reach the agent's pane";
  return { sent: false, why: `${why}; saved to ${path.relative(repo.root, file)}` };
}

/**
 * Type `text` into a Rex pane and submit it. Sent as a bracketed paste, so its newlines stay
 * in the message instead of each one submitting a line of it.
 */
async function rexSend(block: string, text: string): Promise<string | null> {
  const rex = rexCommand();
  const pasted = await run(rex, ['send', '-b', block, `\x1b[200~${text}\x1b[201~`], { timeoutMs: 10_000 });
  if (pasted.code !== 0) return pasted.stderr.trim() || 'rex send failed';
  // The prompt takes a moment to absorb a large paste; Enter before that is lost.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const entered = await run(rex, ['send-key', '-b', block, 'enter'], { timeoutMs: 10_000 });
  return entered.code === 0 ? null : entered.stderr.trim() || 'rex send-key failed';
}

export function rexCommand(): string {
  return process.env['REX_BIN_DIR'] ? path.join(process.env['REX_BIN_DIR'], 'rex') : 'rex';
}
