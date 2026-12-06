import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { stateDir, type Repo } from '../git/repo.js';
import { acquire } from '../git/source.js';
import { contentSide } from '../git/parse.js';
import { authorIntent } from '../git/intent.js';
import { Session } from '../session.js';
import { load as loadStored } from '../state/store.js';
import { describeRefresh, reconcileMarks } from '../state/reconcile.js';
import { reconcileComments } from '../model/comments.js';
import { classifyScaffolding } from '../model/classify.js';
import { heuristicCohorts } from '../model/heuristic.js';
import { buildOrder, layerEntry, progress, step, stepLayer, type Entry } from '../model/order.js';
import { describeSpec, type Hunk, type ReviewSpec } from '../model/types.js';
import { Cache } from '../agent/cache.js';
import { Queue } from '../agent/queue.js';
import { ClaudeProvider } from '../agent/providers/claude.js';
import type { PassDeps } from '../agent/provider.js';
import { isWorthSummarising, summariseFiles } from '../agent/summaries.js';
import { clusterChange } from '../agent/cluster.js';
import { askQuestions } from '../agent/questions.js';
import { codebaseMap } from '../agent/map.js';
import { killAll } from '../util/exec.js';
import { draw, lineAt, type Ui } from './draw.js';
import { deliver, formatNotes } from './agent.js';
import { programStatus, type State } from './status.js';
import { takeMouse } from './mouse.js';
import { highlightHunk, type Token } from './highlight.js';

/** Same limit as the extension's `jury.ai.summariseUpTo` default. */
const SUMMARISE_UP_TO = 60;

/** Where a running jury says it is, so `jury notify --open` does not open a second one. */
export function pidFile(repo: Repo): string {
  return path.join(stateDir(repo), 'tui.pid');
}

/** Written by `jury notify`. Every jury open on the repository watches it, and re-reads the change. */
export function notifyFile(repo: Repo): string {
  return path.join(stateDir(repo), 'notify');
}

export async function runApp(repo: Repo, spec: ReviewSpec, options: { ai: boolean }): Promise<void> {
  const session = new Session(repo, spec);
  const stored = await loadStored(repo, session.id);
  if (stored) session.hydrate({ ...stored, id: session.id, spec, label: session.stored.label });

  const provider = new ClaudeProvider();
  const queue = new Queue(4);
  const logFile = path.join(stateDir(repo), 'tui.log');
  const log = (line: string) => void fs.appendFile(logFile, `${line}\n`).catch(() => {});
  const highlights = new Map<string, Token[][] | null>();
  const ui: Ui = { title: describeSpec(spec), order: [], at: 0, scroll: 0, mode: 'diff', status: '', input: null, highlights, cursor: 0 };

  const out = process.stdout;
  const pending = new Set<string>();
  /** Colour the hunk on screen and the next one, then draw again once colours land. */
  const colour = () => {
    for (const entry of [ui.order[ui.at], ui.order[ui.at + 1]]) {
      const hunk = entry?.hunk;
      if (!hunk || highlights.has(hunk.id) || pending.has(hunk.id)) continue;
      pending.add(hunk.id);
      void highlightHunk(hunk)
        .catch((error: unknown) => (log(`highlight failed: ${String(error)}`), null))
        .then((tokens) => {
          pending.delete(hunk.id);
          highlights.set(hunk.id, tokens);
          if (ui.order[ui.at]?.hunk.id === hunk.id) render();
        });
    }
  };
  const render = () => {
    out.write(`\x1b[H${draw(session, ui, out.columns || 100, out.rows || 30)}`);
    colour();
  };
  /** Tell the terminal what jury is doing, when that changed. */
  let reported = '';
  const report = (state: State, msg = '', percent?: number) => {
    const sequence = programStatus(state, msg, percent);
    if (sequence !== reported) out.write(sequence);
    reported = sequence;
  };
  /**
   * The review is as ready as it will get: `done` while hunks are unread, so a terminal can
   * show there is a review waiting, as it would a finished build; `idle` once all are read.
   */
  const settle = () => {
    if (session.error) return report('error', `Could not read the change: ${session.error}`);
    const { reviewed, total } = progress(ui.order, marked);
    if (total === 0) report('idle', 'Nothing to review');
    else if (reviewed === total) report('idle', `All ${total} hunks reviewed`);
    else report('done', `${total - reviewed} of ${total} hunks to review`);
  };
  const say = (status: string) => {
    ui.status = status;
    render();
  };
  const marked = (id: string) => session.marks.has(id);
  const unread = (entry: Entry) => !marked(entry.hunk.id);

  /** The first added or removed line: where reading a hunk starts. */
  const firstChange = (entry: Entry | undefined) =>
    Math.max(0, entry?.hunk.lines.findIndex((line) => line[0] === '+' || line[0] === '-') ?? 0);
  /** Move to an entry, scrolled to its top. */
  const go = (index: number) => {
    ui.at = Math.max(0, Math.min(index, ui.order.length - 1));
    ui.cursor = firstChange(ui.order[ui.at]);
    ui.scroll = 0;
    ui.mode = 'diff';
    render();
  };
  /** Move the cursor within the hunk; the view follows it. In the walkthrough, just scroll. */
  const move = (delta: number) => {
    if (ui.mode === 'walkthrough') ui.scroll = Math.max(0, ui.scroll + delta);
    else ui.cursor = Math.max(0, Math.min(ui.cursor + delta, (ui.order[ui.at]?.hunk.lines.length ?? 1) - 1));
    render();
  };
  /** Reset the reading order, staying on the hunk being read when it is still there. */
  const reorder = (keep?: string) => {
    ui.order = buildOrder(session.cohorts, session.files);
    const kept = keep ? ui.order.findIndex((e) => e.hunk.id === keep) : -1;
    if (kept >= 0) {
      ui.at = kept;
      ui.cursor = Math.min(ui.cursor, Math.max(0, (ui.order[kept]?.hunk.lines.length ?? 1) - 1));
    } else {
      const first = step(ui.order, -1, 1, unread);
      ui.at = first >= 0 ? first : 0;
      ui.cursor = firstChange(ui.order[ui.at]);
      ui.scroll = 0;
    }
  };
  const persist = async () => {
    try {
      await session.persist();
    } catch (error) {
      say(`progress NOT saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const deps = (): PassDeps => ({
    provider,
    queue,
    cache: new Cache(path.join(stateDir(repo), 'cache')),
    owner: session.id,
    log,
  });

  /**
   * The hunks of the last load that succeeded: what a refresh carries marks over from. Not
   * `session.files`, which is empty while the first load runs and after one fails; carrying
   * marks over from nothing would drop every one of them, and save that.
   */
  let known: Hunk[] | null = null;

  /** Acquire, classify, group by file. The model passes follow in the background. */
  const load = async (): Promise<boolean> => {
    const live = session.reload();
    session.loading = true;
    report('working', 'Reading the change');
    render();
    try {
      const acquired = await acquire(repo, spec);
      if (!live()) return false;
      session.base = acquired.base;
      session.head = acquired.head;
      session.files = acquired.files;
      session.error = null;
      await classifyScaffolding(repo, session.files, { overrides: session.notScaffolding, fromDisk: spec.kind === 'worktree' });
      session.cohorts = heuristicCohorts(session.files);
      session.overview = '';
      session.notes = [];
      if (live()) known = session.files.flatMap((file) => file.hunks);
    } catch (error) {
      session.files = [];
      session.cohorts = [];
      session.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (live()) session.loading = false;
    }
    if (!live()) return false;
    reorder(ui.order[ui.at]?.hunk.id);
    render();
    if (!session.error && options.ai) void organise(live);
    else settle();
    return true;
  };

  /** Passes 1–3. If any fails, the review stays grouped by file. Settles unless overtaken. */
  const organise = async (live: () => boolean, fresh = false) => {
    await organiseOnce(live, fresh);
    if (live()) settle();
  };
  const organiseOnce = async (live: () => boolean, fresh: boolean) => {
    const { ok, reason } = await provider.available();
    if (!ok) return say(`grouped by file (${reason ?? 'model unavailable'})`);
    const d = deps();
    try {
      const worth = session.files.filter(isWorthSummarising).length;
      if (!fresh && worth > 0 && worth <= SUMMARISE_UP_TO) {
        let done = 0;
        say(`reading the change 0/${worth}…`);
        await summariseFiles(d, session.files, (event) => {
          if (!live()) return;
          if (event.kind === 'summary') session.summaries.set(event.path, event.summary);
          report('working', 'Reading the change', (++done / worth) * 100);
          say(`reading the change ${done}/${worth}…`);
        });
      }
      if (!live()) return;

      report('working', 'Grouping the change');
      say('grouping the change…');
      const [intent, map] = await Promise.all([
        authorIntent(repo, spec, session.base, session.head),
        codebaseMap(repo, session.files.map((file) => file.path)),
      ]);
      const result = await clusterChange(d, session.files, session.summaries, fresh, intent, map);
      if (!live()) return;
      if (!result.ok) return say(result.reason === 'cancelled' ? '' : `grouped by file (${result.reason})`);

      session.cohorts = result.merged.cohorts;
      session.overview = result.merged.summary;
      session.notes = result.merged.notes;
      session.diagram = result.merged.diagram;
      session.clustered = true;
      reorder(ui.order[ui.at]?.hunk.id);
      const count = session.cohorts.filter((c) => c.kind !== 'scaffolding').length;
      say(`grouped into ${count} change${count === 1 ? '' : 's'}${result.cached ? ' (cached)' : ''} · writing questions…`);

      report('working', 'Writing questions to check');
      const questions = await askQuestions(d, session.cohorts, session.files);
      if (!live()) return;
      if (questions.ok) for (const [cohort, list] of questions.questions) cohort.questions = list;
      say(`grouped into ${count} change${count === 1 ? '' : 's'} · s for the walkthrough`);
    } catch (error) {
      log(`organise failed: ${String(error)}`);
      if (live()) say('grouped by file (model failed, see .git/jury/tui.log)');
    }
  };

  /** Re-diff, keep the marks whose hunks are untouched, and group again. */
  const refresh = async () => {
    queue.cancel(session.id);
    const previous = known;
    session.clustered = false;
    session.changed = new Set();
    if (!(await load()) || session.error || previous === null) return;
    const current = session.files.flatMap((file) => file.hunks);
    const { marks, changed, anchors, report } = reconcileMarks(previous, current, session.marks);
    session.marks = marks;
    session.changed = changed;
    session.comments = reconcileComments(session.comments, anchors).comments;
    await persist();
    if (ui.status === '' || ui.status.startsWith('refreshed')) say(describeRefresh(report, changed.size));
  };

  const toggle = async (ids: readonly string[], on: boolean) => {
    for (const id of ids) on ? session.marks.add(id) : session.marks.delete(id);
    // Only finishing, or unfinishing, changes what the terminal is told: the reviewer is
    // here, reading, and needs no telling that hunks are left.
    const { reviewed, total } = progress(ui.order, marked);
    if ((total > 0 && reviewed === total) || reported.includes('state=idle')) settle();
    await persist();
  };

  const editHere = () => {
    const entry = ui.order[ui.at];
    if (!entry || entry.file.status === 'deleted') return say('nothing on disk to open');
    // A removed line has no place in the file on disk; open where the new side is instead.
    const at = lineAt(entry.hunk, ui.cursor);
    const line = contentSide(entry.file) === 'new' && at.side === 'old' ? lineAt(entry.hunk, ui.cursor + 1).line : at.line;
    // Through the shell, as other programs run it: `code --wait` is a command with arguments.
    const editor = process.env['VISUAL'] || process.env['EDITOR'] || 'vi';
    const args = [`+${line}`, entry.file.path];
    teardown(false);
    const result =
      process.platform === 'win32'
        ? spawnSync(`${editor} ${args.map((a) => `"${a}"`).join(' ')}`, { cwd: repo.root, stdio: 'inherit', shell: true })
        : spawnSync('/bin/sh', ['-c', `${editor} "$@"`, 'sh', ...args], { cwd: repo.root, stdio: 'inherit' });
    setup();
    if (result.error || result.status !== 0) say(`${editor} failed: ${result.error?.message ?? `exit ${result.status}`}`);
    void refresh();
  };

  /**
   * Where the note being typed goes: fixed when it is started, since a refresh while it is
   * being typed can move the view to other code.
   */
  let noteAt: { hunkId: string; offset: number; side: 'old' | 'new' } | null = null;
  const startNote = () => {
    const entry = ui.order[ui.at];
    if (!entry) return;
    noteAt = { hunkId: entry.hunk.id, offset: ui.cursor, side: entry.hunk.lines[ui.cursor]?.[0] === '-' ? 'old' : 'new' };
    ui.input = '';
    render();
  };
  const saveNote = async (body: string) => {
    const at = noteAt;
    noteAt = null;
    if (!at || !body.trim()) return;
    // Its code changed while the note was written: kept, and listed as having lost its place.
    const orphaned = !ui.order.some((e) => e.hunk.id === at.hunkId);
    session.comments.push({ id: randomUUID(), ...at, body: body.trim(), orphaned, moved: false, createdAt: Date.now() });
    if (orphaned) say('note saved, but the code it was on changed while you wrote it');
    await persist();
  };

  /** Hand the notes not yet sent to the agent, in the pane `jury notify` was last run from. */
  let sending = false;
  const sendNotes = async () => {
    // One send at a time: a second press during the first would send the same notes again.
    if (sending) return;
    const notes = session.comments.filter(
      (c) => !c.resolved && !c.sentToAgent && !c.orphaned && ui.order.some((e) => e.hunk.id === c.hunkId),
    );
    const count = `${notes.length} note${notes.length === 1 ? '' : 's'}`;
    if (notes.length === 0) return say('no unsent notes (c to write one)');
    sending = true;
    try {
      say(`sending ${count}…`);
      const what = spec.kind === 'worktree' ? 'your uncommitted changes' : describeSpec(spec);
      const delivery = await deliver(repo, formatNotes(notes, ui.order, what));
      if (!delivery.sent) return say(`${count} not sent: ${delivery.why}`);
      const at = Date.now();
      for (const note of notes) note.sentToAgent = at;
      await persist();
      say(`sent ${count} (${delivery.how})`);
    } finally {
      sending = false;
    }
  };

  const onKey = (str: string | undefined, key: readline.Key) => {
    if (ui.input !== null) {
      if (key.name === 'escape') ui.input = null;
      else if (key.name === 'return') {
        void saveNote(ui.input).then(render);
        ui.input = null;
      } else if (key.name === 'backspace') ui.input = ui.input.slice(0, -1);
      else if (str && !key.ctrl && !key.meta && str >= ' ') ui.input += str;
      return render();
    }

    const entry = ui.order[ui.at];
    const page = Math.max(1, Math.floor((out.rows || 30) / 2));
    if (key.ctrl && key.name === 'c') return quit();
    if (key.ctrl && key.name === 'd') return move(page);
    if (key.ctrl && key.name === 'u') return move(-page);
    switch (key.name === 'down' || key.name === 'up' || key.name === 'pagedown' || key.name === 'pageup' ? key.name : str) {
      case 'q':
        return quit();
      case 'j':
        return go(step(ui.order, ui.at, 1));
      case 'k':
        return go(step(ui.order, ui.at, -1));
      case 'down':
        return move(1);
      case 'up':
        return move(-1);
      case 'J':
        return go(stepLayer(ui.order, ui.at, 1));
      case 'K':
        return go(stepLayer(ui.order, ui.at, -1));
      case 'g':
        return go(0);
      case 'G':
        return go(ui.order.length - 1);
      case 'u': {
        const next = step(ui.order, ui.at, 1, unread);
        return next === ui.at ? say('no unread hunk after this one') : go(next);
      }
      case 'pagedown':
        return move(page);
      case 'pageup':
        return move(-page);
      case 'a':
        return void sendNotes();
      case 'm':
        if (!entry) return;
        return void toggle([entry.hunk.id], !marked(entry.hunk.id)).then(render);
      case ' ':
        if (!entry) return;
        return void toggle([entry.hunk.id], true).then(() => go(step(ui.order, ui.at, 1, unread)));
      case 'M':
        if (!entry) return;
        return void toggle(entry.layer.hunkIds, true).then(() => go(stepLayer(ui.order, ui.at, 1)));
      case 'c':
        return startNote();
      case 's':
        ui.mode = ui.mode === 'walkthrough' ? 'diff' : 'walkthrough';
        ui.scroll = 0;
        return render();
      case 'e':
        return editHere();
      case 'r':
        return void refresh();
      case 'R':
        if (!options.ai) return say('started with --no-ai');
        queue.cancel(session.id);
        session.clustered = false;
        return void organise(session.live(), true);
    }
  };

  let lastClick = { at: 0, row: -1 };
  /** A left click at a 0-based column and row, placed by what the last frame drew there. */
  const click = (col: number, row: number) => {
    const hits = ui.hits;
    if (!hits || ui.input !== null) return;
    const bodyHeight = (out.rows || 30) - 2;
    const double = row === lastClick.row && Date.now() - lastClick.at < 400;
    lastClick = { at: Date.now(), row };

    if (row === bodyHeight + 1) {
      const hint = hits.keys.find((k) => col >= k.from && col < k.to);
      if (hint) onKey(hint.key.length === 1 ? hint.key : undefined, { name: hint.key === ' ' ? 'space' : hint.key.toLowerCase(), sequence: hint.key });
      return;
    }
    if (row >= bodyHeight) return;
    const inTree = col < hits.treeWidth;
    const hit = inTree ? hits.tree[row] : hits.right[row];
    if (!hit) return;

    if (hit.kind === 'cohort' || hit.kind === 'layer') {
      const layer = hit.kind === 'layer' ? hit.layer : 0;
      const ids = session.cohorts[hit.cohort]?.layers[layer]?.hunkIds ?? [];
      // The tick at the start of a step's row marks or unmarks the whole step.
      if (hit.kind === 'layer' && col <= 4) return void toggle(ids, !ids.every(marked)).then(render);
      const index = layerEntry(ui.order, hit.cohort, layer, marked);
      if (index >= 0) go(index);
    } else if (hit.kind === 'line') {
      ui.cursor = hit.index;
      if (double) startNote();
      else render();
    } else move(Math.max(1, Math.floor(bodyHeight / 2)));
  };

  const setup = () => {
    // Alternate screen, no cursor, and mouse reports (SGR) for clicks and the wheel.
    out.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[?1000h\x1b[?1006h');
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    render();
  };
  const teardown = (final: boolean) => {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    if (!final) process.stdin.pause();
    out.write('\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l');
  };

  const pid = pidFile(repo);
  const quit = () => {
    queue.cancelAll();
    killAll();
    report('clear');
    teardown(true);
    // Only remove the file if it is still ours: a newer TUI may have taken it over.
    void fs
      .readFile(pid, 'utf8')
      .then((text) => (text.trim() === String(process.pid) ? fs.rm(pid, { force: true }) : undefined))
      .catch(() => {})
      .finally(() => process.exit(0));
  };

  await fs.mkdir(stateDir(repo), { recursive: true });
  await fs.writeFile(pid, String(process.pid));
  // Mouse reports are taken out before readline sees them: it would read the digits and the
  // final M of one as key presses, and M marks a whole step.
  const keys = new PassThrough();
  readline.emitKeypressEvents(keys);
  keys.on('keypress', onKey);
  let held = '';
  process.stdin.on('data', (chunk: Buffer) => {
    const { keys: text, reports, rest } = takeMouse(held + chunk.toString('utf8'));
    held = rest;
    for (const { button, x, y, pressed } of reports) {
      if (button === 64) move(-3);
      else if (button === 65) move(3);
      else if (button === 0 && pressed) click(x - 1, y - 1);
    }
    if (text) keys.write(text);
  });
  out.on('resize', () => {
    out.write('\x1b[2J');
    render();
  });
  // `jury notify` writes this file when the code changed, an agent's turn say. A burst of
  // events for one write is one refresh.
  let notified: NodeJS.Timeout | undefined;
  watch(stateDir(repo), (_, name) => {
    if (name !== path.basename(notifyFile(repo))) return;
    clearTimeout(notified);
    notified = setTimeout(() => void refresh(), 150);
  }).on('error', (error) => log(`watching for jury notify failed: ${String(error)}`));
  process.on('SIGTERM', quit);
  process.on('SIGHUP', quit);
  setup();
  await load();
}
