import type { Entry } from '../model/order.js';
import { progress } from '../model/order.js';
import type { Cohort, Comment, Hunk } from '../model/types.js';
import type { Token } from './highlight.js';

/** What the screen shows besides the review itself. */
export type Ui = {
  title: string;
  order: Entry[];
  /** Index into `order` of the hunk being read. */
  at: number;
  /** Lines scrolled past at the top of the right pane. Moved by `draw` to keep the cursor in view. */
  scroll: number;
  /** The line of the hunk the cursor is on, by index in `hunk.lines`. Notes attach to it. */
  cursor: number;
  mode: 'diff' | 'walkthrough';
  /** What is running, or the last thing that happened. */
  status: string;
  /** Set while a note is being typed. */
  input: string | null;
  /** Syntax colours by hunk id, once worked out; null when the language is unknown. */
  highlights: ReadonlyMap<string, Token[][] | null>;
  /** What is under each part of the last frame, written by `draw` so a click can be placed. */
  hits?: Hits;
};

/** Something on screen a click can land on. */
export type Hit =
  | { kind: 'cohort'; cohort: number }
  | { kind: 'layer'; cohort: number; layer: number }
  | { kind: 'line'; index: number }
  | { kind: 'more' };

/** Per body row, the hit in the tree and in the right pane; and the key hints by column. */
export type Hits = {
  treeWidth: number;
  tree: (Hit | undefined)[];
  right: (Hit | undefined)[];
  keys: { from: number; to: number; key: string }[];
};

/** The parts of a session the screen reads. `Session` satisfies it. */
export type Review = {
  cohorts: Cohort[];
  marks: ReadonlySet<string>;
  changed: ReadonlySet<string>;
  comments: Comment[];
  overview: string;
  notes: string[];
  error: string | null;
  loading: boolean;
};

/**
 * One row. `text` is drawn in `style`, then each part of `tail` in its own; `fill` is put
 * under all of it, the padding included, so an added line is a band across the pane.
 */
type Line = { text: string; style?: string; tail?: { text: string; style: string }[]; fill?: string; hit?: Hit };

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const INVERT = '\x1b[7m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
/** Backgrounds for added and removed lines: a faint tint, so the code's own colours lead. */
const ADDED_BG = '\x1b[48;2;22;40;28m';
const REMOVED_BG = '\x1b[48;2;48;26;30m';

const KEYS = 'j/k hunk  J/K step  ↑/↓ line  space mark+next  m mark  c note  a send notes  s walkthrough  e edit  r refresh  q quit';

/** One whole frame, `height` rows of exactly `width` columns, ready to write after a cursor-home. */
export function draw(review: Review, ui: Ui, width: number, height: number): string {
  const bodyHeight = Math.max(1, height - 2);
  const treeWidth = width < 70 ? 0 : Math.min(44, Math.max(24, Math.floor(width * 0.32)));
  const rightWidth = treeWidth ? width - treeWidth - 1 : width;

  const tree = treeWidth ? treeLines(review, ui, treeWidth) : { lines: [], current: 0 };
  // Keep the current step in view, a few rows below the top when there is room.
  const treeTop = Math.max(0, Math.min(tree.current - 3, tree.lines.length - bodyHeight));
  const { lines: right, cursorRow, cursorEnd } =
    ui.mode === 'walkthrough' ? { lines: walkthroughLines(review, rightWidth), cursorRow: -1, cursorEnd: -1 } : diffLines(review, ui, rightWidth);
  if (cursorRow >= 0) {
    // Follow the cursor and the notes under its line, moving the view no more than needed.
    // The last row may be the "more lines" marker, so it does not count as in view.
    if (ui.cursor === 0) ui.scroll = 0;
    else if (cursorRow < ui.scroll) ui.scroll = cursorRow;
    else if (cursorEnd >= ui.scroll + bodyHeight - 1) ui.scroll = Math.min(cursorRow, cursorEnd - bodyHeight + 2);
  }
  ui.scroll = Math.max(0, Math.min(ui.scroll, right.length - bodyHeight));
  const below = right.length - ui.scroll - bodyHeight;

  const rows: string[] = [];
  const hits: Hits = { treeWidth, tree: [], right: [], keys: keyColumns() };
  for (let row = 0; row < bodyHeight; row += 1) {
    const more = row === bodyHeight - 1 && below > 0;
    const line: Line | undefined = more
      ? { text: ` ↓ ${below + 1} more lines (↓, ctrl+d, or click)`, style: `${DIM}${INVERT}`, hit: { kind: 'more' } }
      : right[ui.scroll + row];
    const treeLine = tree.lines[treeTop + row];
    hits.right.push(line?.hit);
    hits.tree.push(treeLine?.hit);
    const r = paint(line ?? { text: '' }, rightWidth);
    rows.push(treeWidth ? `${paint(treeLine ?? { text: '' }, treeWidth)}${DIM}│${RESET}${r}` : r);
  }
  ui.hits = hits;

  const { reviewed, total } = progress(ui.order, (id) => review.marks.has(id));
  const state = review.error ? `error: ${review.error}` : review.loading ? 'reading the change…' : ui.status;
  rows.push(paint({ text: ` Jury · ${ui.title} · ${reviewed}/${total} reviewed${state ? ` · ${state}` : ''}`, style: INVERT }, width));
  rows.push(
    ui.input !== null
      ? paint({ text: ` note: ${ui.input}▏  (enter saves, esc cancels)`, style: YELLOW }, width)
      : paint({ text: ` ${KEYS}`, style: DIM }, width),
  );
  return rows.join('\r\n');
}

/**
 * Where each key hint is in the bottom row, and the key it stands for: the first one named,
 * so `j/k hunk` is `j`. The row starts with a space.
 */
function keyColumns(): Hits['keys'] {
  const out: Hits['keys'] = [];
  let from = 1;
  for (const hint of KEYS.split('  ')) {
    const name = hint.split(' ')[0]!.split('/')[0]!;
    const key = name === 'space' ? ' ' : name === '↑' ? 'down' : name;
    out.push({ from, to: from + hint.length, key });
    from += hint.length + 2;
  }
  return out;
}

/** Cohorts and their steps, with the current step highlighted. */
function treeLines(review: Review, ui: Ui, width: number): { lines: Line[]; current: number } {
  const lines: Line[] = [];
  let current = 0;
  const here = ui.order[ui.at];
  const marked = (id: string) => review.marks.has(id);

  review.cohorts.forEach((cohort, ci) => {
    const hunks = cohort.layers.flatMap((layer) => layer.hunkIds);
    const done = hunks.filter(marked).length;
    if (cohort.kind === 'scaffolding') {
      lines.push({ text: `  Scaffolding (${hunks.length}, skipped)`, style: DIM, hit: { kind: 'cohort', cohort: ci } });
      return;
    }
    const flag = cohort.mismatch ? '! ' : cohort.risk === 'high' ? '● ' : '  ';
    const count = `${done}/${hunks.length}`;
    lines.push({
      text: `${fit(`${flag}${ci + 1} ${cohort.title}`, width - count.length - 1)} ${count}`,
      style: done === hunks.length ? DIM : cohort.mismatch ? `${BOLD}${YELLOW}` : BOLD,
      hit: { kind: 'cohort', cohort: ci },
    });

    cohort.layers.forEach((layer, li) => {
      const read = layer.hunkIds.filter(marked).length;
      const tick = read === 0 ? '·' : read === layer.hunkIds.length ? '✓' : '◐';
      const fresh = layer.hunkIds.some((id) => review.changed.has(id)) ? ' *' : '';
      const isHere = here?.cohortIndex === ci && here.layerIndex === li;
      if (isHere) current = lines.length;
      lines.push({
        text: `   ${tick} ${ci + 1}.${li + 1} ${layer.title}${fresh}`,
        style: isHere ? INVERT : read === layer.hunkIds.length ? DIM : '',
        hit: { kind: 'layer', cohort: ci, layer: li },
      });
    });
  });
  return { lines, current };
}

/** The step's note, then the hunk being read with line numbers and its notes. */
function diffLines(review: Review, ui: Ui, width: number): { lines: Line[]; cursorRow: number; cursorEnd: number } {
  const entry = ui.order[ui.at];
  if (!entry) {
    return { lines: [{ text: review.loading ? ' Reading the change…' : ' Nothing to review.', style: DIM }], cursorRow: -1, cursorEnd: -1 };
  }
  const { cohort, layer, file, hunk } = entry;
  const lines: Line[] = [];

  lines.push({ text: ` ${entry.cohortIndex + 1}.${entry.layerIndex + 1} ${layer.title}`, style: BOLD });
  for (const text of wrap(layer.summary || cohort.summary, width - 2).slice(0, 4)) lines.push({ text: ` ${text}`, style: DIM });
  if (cohort.mismatch) {
    for (const text of wrap(`Not as described: ${cohort.mismatch}`, width - 2)) lines.push({ text: ` ${text}`, style: YELLOW });
  }

  const inLayer = ui.order.filter((e) => e.layer === layer);
  const position = inLayer.indexOf(entry) + 1;
  const tags = [
    `${position}/${inLayer.length}`,
    review.marks.has(hunk.id) ? '✓ reviewed' : '',
    review.changed.has(hunk.id) ? 'changed' : '',
    entry.scaffolding ? `scaffolding: ${hunk.scaffolding?.reason ?? ''}` : '',
  ].filter(Boolean);
  lines.push({ text: '' });
  lines.push({ text: ` ${file.path}${file.oldPath ? ` (from ${file.oldPath})` : ''}  ${tags.join(' · ')}`, style: CYAN });
  lines.push({ text: ` @@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.symbol ? ` ${hunk.symbol}` : ''}`, style: DIM });

  if (hunk.kind !== 'text') lines.push({ text: `  (${hunk.kind === 'empty' ? 'empty file' : hunk.kind})`, style: DIM });
  const notes = review.comments.filter((c) => c.hunkId === hunk.id);
  let cursorRow = -1;
  let cursorEnd = -1;
  for (const [index, line] of numbered(hunk, ui.highlights.get(hunk.id) ?? null, ui.cursor).entries()) {
    if (index === ui.cursor) cursorRow = lines.length;
    lines.push(line);
    for (const note of notes.filter((c) => c.offset === index)) lines.push(...noteLines(note, width));
    if (index === ui.cursor) cursorEnd = lines.length - 1;
  }
  for (const note of notes.filter((c) => c.offset >= hunk.lines.length)) lines.push(...noteLines(note, width));
  return { lines, cursorRow, cursorEnd };
}

function noteLines(note: Comment, width: number): Line[] {
  const head = note.resolved ? '✎ (resolved) ' : note.sentToAgent ? '✎ (sent) ' : '✎ ';
  return wrap(head + note.body, width - 12).map((text) => ({ text: `           ${text}`, style: YELLOW }));
}

/**
 * Diff lines with old and new line numbers in a gutter. With syntax colours, added and
 * removed lines are told apart by their background instead, so the code keeps its colours.
 */
function numbered(hunk: Hunk, colours: Token[][] | null, cursor: number): Line[] {
  // A band only says something next to lines without one. In a hunk that is all added (a new
  // file) or all removed, it would say nothing, across the whole screen: the sign does instead.
  const signs = new Set(hunk.lines.map((line) => line[0]).filter((sign) => sign !== '\\'));
  const banded = signs.size > 1;
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  const pad = (n: number | null) => (n === null ? '    ' : String(n).padStart(4));
  return hunk.lines.map((raw, index) => {
    const sign = raw[0];
    const gutterStyle = index === cursor ? INVERT : DIM;
    const hit: Hit = { kind: 'line', index };
    if (sign === '\\') return { text: '         ', style: gutterStyle, tail: [{ text: `  ${raw}`, style: DIM }], hit };
    const gutter =
      sign === '+' ? `${pad(null)} ${pad(newLine++)}` : sign === '-' ? `${pad(oldLine++)} ${pad(null)}` : `${pad(oldLine++)} ${pad(newLine++)}`;
    const colour = sign === '+' ? GREEN : sign === '-' ? RED : DIM;
    const tokens = colours?.[index];
    const fill = tokens && banded ? (sign === '+' ? ADDED_BG : sign === '-' ? REMOVED_BG : undefined) : undefined;
    return {
      text: gutter,
      style: gutterStyle,
      tail: tokens
        ? [{ text: ` ${sign === ' ' ? ' ' : sign!}`, style: colour }, ...tokens.map((t) => ({ text: t.text, style: t.color ? fg(t.color) : '' }))]
        : [{ text: ` ${raw}`, style: colour }],
      ...(fill ? { fill } : {}),
      hit,
    };
  });
}

/** The file line a hunk line is on, on the side it belongs to: a removed line has only an old one. */
export function lineAt(hunk: Hunk, offset: number): { side: 'old' | 'new'; line: number } {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  for (const raw of hunk.lines.slice(0, offset)) {
    if (raw[0] === '-') oldLine += 1;
    else if (raw[0] === '+') newLine += 1;
    else if (raw[0] === ' ') {
      oldLine += 1;
      newLine += 1;
    }
  }
  return hunk.lines[offset]?.[0] === '-' ? { side: 'old', line: oldLine } : { side: 'new', line: newLine };
}

function fg(hex: string): string {
  const n = parseInt(hex.slice(1, 7), 16);
  return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
}

/** What the change is, before any of it: the model's account, cohort by cohort. */
function walkthroughLines(review: Review, width: number): Line[] {
  const lines: Line[] = [{ text: ' Walkthrough  (s to go back)', style: BOLD }, { text: '' }];
  const para = (text: string, style = '', indent = ' ') => {
    for (const line of wrap(text, width - indent.length - 1)) lines.push({ text: indent + line, style });
  };
  if (review.overview) para(review.overview);
  else para('No summary yet: the model has not grouped this change (or is not available).', DIM);
  if (review.notes.length) {
    lines.push({ text: '' });
    for (const note of review.notes) para(`• ${note}`, YELLOW);
  }
  review.cohorts.forEach((cohort, ci) => {
    if (cohort.kind === 'scaffolding') return;
    lines.push({ text: '' });
    lines.push({ text: ` ${ci + 1}. ${cohort.title}  [${cohort.kind}, ${cohort.risk} risk]`, style: BOLD });
    if (cohort.summary) para(cohort.summary, '', '    ');
    if (cohort.mismatch) para(`Not as described: ${cohort.mismatch}`, YELLOW, '    ');
    for (const q of cohort.questions ?? []) para(`? ${q.perspective}: ${q.question}`, CYAN, '    ');
    cohort.layers.forEach((layer, li) => para(`${ci + 1}.${li + 1} ${layer.title}`, DIM, '      '));
  });
  return lines;
}

function paint(line: Line, width: number): string {
  if (!line.tail && !line.fill) return `${line.style ?? ''}${fit(line.text, width)}${RESET}`;
  const cells: [string, string][] = [];
  for (const part of [{ text: line.text, style: line.style ?? '' }, ...(line.tail ?? [])]) {
    for (const ch of clean(part.text)) cells.push([ch, part.style]);
  }
  if (cells.length > width) {
    cells.length = Math.max(0, width - 1);
    cells.push(['…', DIM]);
  }
  const fill = line.fill ?? '';
  let out = '';
  let current: string | null = null;
  for (const [ch, style] of cells) {
    if (style !== current) out += `${RESET}${fill}${style}`;
    current = style;
    out += ch;
  }
  return `${out}${RESET}${fill}${' '.repeat(width - cells.length)}${RESET}`;
}

function clean(text: string): string[] {
  // eslint-disable-next-line no-control-regex
  return [...text.replace(/\t/g, '    ').replace(/[\x00-\x1f\x7f]/g, '')];
}

/** Exactly `width` columns: tabs expanded, control characters dropped, cut or padded. */
export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  const cells = clean(text);
  if (cells.length > width) return cells.slice(0, width - 1).join('') + '…';
  return cells.join('') + ' '.repeat(width - cells.length);
}

export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > width) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out;
}
