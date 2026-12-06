import { describe, expect, it } from 'vitest';
import { draw, fit, lineAt, type Review, type Ui } from '../../src/tui/draw.js';
import { deliver, formatNotes, rememberAgent } from '../../src/tui/agent.js';
import { programStatus } from '../../src/tui/status.js';
import { takeMouse } from '../../src/tui/mouse.js';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { buildOrder } from '../../src/model/order.js';
import { heuristicCohorts } from '../../src/model/heuristic.js';
import type { FileChange } from '../../src/git/parse.js';

const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

const files: FileChange[] = [
  {
    path: 'src/token.ts',
    status: 'modified',
    binary: false,
    stats: { added: 1, removed: 1 },
    hunks: [
      {
        id: 'h1',
        path: 'src/token.ts',
        oldStart: 12,
        oldCount: 2,
        newStart: 12,
        newCount: 2,
        lines: [' const now = Date.now();', '-return exp < now;', '+return exp <= now;'],
        stats: { added: 1, removed: 1 },
        kind: 'text',
      },
    ],
  },
];

const cohorts = heuristicCohorts(files);
const review: Review = {
  cohorts,
  marks: new Set(['h1']),
  changed: new Set(),
  comments: [{ id: 'c', hunkId: 'h1', offset: 1, side: 'old', body: 'inclusive now?', orphaned: false, moved: false, createdAt: 0 }],
  overview: 'Tokens expiring exactly now are accepted.',
  notes: [],
  error: null,
  loading: false,
};
const ui: Ui = { title: 'working tree', order: buildOrder(cohorts, files), at: 0, scroll: 0, mode: 'diff', status: '', input: null, highlights: new Map(), cursor: 1 };

describe('draw', () => {
  it('fills the screen exactly, every row the full width', () => {
    const rows = strip(draw(review, ui, 100, 20)).split('\r\n');
    expect(rows).toHaveLength(20);
    for (const row of rows) expect([...row]).toHaveLength(100);
  });

  it('shows the hunk with line numbers, its note, and progress', () => {
    const text = strip(draw(review, ui, 120, 30));
    expect(text).toContain('src/token.ts');
    expect(text).toMatch(/\s13\s+-return exp < now;/);
    expect(text).toMatch(/\s13\s+\+return exp <= now;/);
    expect(text).toContain('✎ inclusive now?');
    expect(text).toContain('1/1 reviewed');
  });

  it('shows the walkthrough instead of the diff', () => {
    const text = strip(draw(review, { ...ui, mode: 'walkthrough' }, 120, 30));
    expect(text).toContain('Tokens expiring exactly now are accepted.');
    expect(text).not.toContain('return exp');
  });
});

describe('fit', () => {
  it('pads, cuts with an ellipsis, and expands tabs', () => {
    expect(fit('ab', 4)).toBe('ab  ');
    expect(fit('abcdef', 4)).toBe('abc…');
    expect(fit('\tx', 6)).toBe('    x ');
  });
});

describe('highlightHunk', () => {
  it('colours each side with its own context, and keeps every character', async () => {
    const { highlightHunk } = await import('../../src/tui/highlight.js');
    const hunk = files[0]!.hunks[0]!;
    const tokens = await highlightHunk(hunk);
    expect(tokens).toHaveLength(hunk.lines.length);
    hunk.lines.forEach((line, i) => expect(tokens![i]!.map((t) => t.text).join('')).toBe(line.slice(1)));
    expect(tokens![2]!.find((t) => t.text === 'return')?.color).toMatch(/^#[0-9A-F]{6}/i);
  });

  it('leaves files of unknown language plain', async () => {
    const { highlightHunk } = await import('../../src/tui/highlight.js');
    expect(await highlightHunk({ ...files[0]!.hunks[0]!, path: 'notes.unknownext' })).toBeNull();
  });
});

describe('scrolling a long hunk', () => {
  const long: FileChange = {
    path: 'src/long.ts',
    status: 'added',
    binary: false,
    stats: { added: 100, removed: 0 },
    hunks: [
      {
        id: 'long',
        path: 'src/long.ts',
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: 100,
        lines: Array.from({ length: 100 }, (_, i) => `+line ${i + 1};`),
        stats: { added: 100, removed: 0 },
        kind: 'text',
      },
    ],
  };
  const longCohorts = heuristicCohorts([long]);
  const at = (cursor: number): Ui => ({ ...ui, order: buildOrder(longCohorts, [long]), cursor, scroll: 0 });

  it('says how much is below the screen', () => {
    const text = strip(draw({ ...review, cohorts: longCohorts }, at(0), 100, 20));
    expect(text).toContain('line 10;');
    expect(text).not.toContain('line 50;');
    expect(text).toMatch(/↓ \d+ more lines/);
  });

  it('follows the cursor to the end, and then there is nothing more', () => {
    const view = at(99);
    const text = strip(draw({ ...review, cohorts: longCohorts }, view, 100, 20));
    expect(text).toContain('line 100;');
    expect(text).not.toContain('more lines');
    expect(view.scroll).toBeGreaterThan(0);
  });
});

describe('lineAt', () => {
  it('numbers removed lines on the old side and the rest on the new', () => {
    const hunk = files[0]!.hunks[0]!;
    expect(lineAt(hunk, 0)).toEqual({ side: 'new', line: 12 });
    expect(lineAt(hunk, 1)).toEqual({ side: 'old', line: 13 });
    expect(lineAt(hunk, 2)).toEqual({ side: 'new', line: 13 });
  });
});

describe('formatNotes', () => {
  it('says where each note is, quotes the line, and keeps the note', () => {
    const text = formatNotes([{ ...review.comments[0]!, offset: 2, side: 'new' }], ui.order, 'main...feature');
    expect(text.startsWith('Review notes on main...feature, from Jury:')).toBe(true);
    expect(text).toContain('1. src/token.ts:13');
    expect(text).toContain('> +return exp <= now;');
    expect(text).toContain('inclusive now?');
  });
});

describe('a note under the cursor', () => {
  it('is kept on screen when the cursor is on the last row', () => {
    const long = Array.from({ length: 60 }, (_, i) => `+line ${i + 1};`);
    const file: FileChange = {
      path: 'src/n.ts',
      status: 'added',
      binary: false,
      stats: { added: 60, removed: 0 },
      hunks: [{ id: 'n', path: 'src/n.ts', oldStart: 0, oldCount: 0, newStart: 1, newCount: 60, lines: long, stats: { added: 60, removed: 0 }, kind: 'text' }],
    };
    const cs = heuristicCohorts([file]);
    const note = { ...review.comments[0]!, hunkId: 'n', offset: 30, body: 'look here' };
    const text = strip(draw({ ...review, cohorts: cs, comments: [note] }, { ...ui, order: buildOrder(cs, [file]), cursor: 30, scroll: 0 }, 100, 30));
    expect(text).toContain('line 31;');
    expect(text).toContain('look here');
  });
});

describe('change backgrounds', () => {
  const plain = (lines: string[]): FileChange => ({
    path: 'src/b.ts',
    status: 'modified',
    binary: false,
    stats: { added: 1, removed: 1 },
    hunks: [{ id: 'b', path: 'src/b.ts', oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines, stats: { added: 1, removed: 1 }, kind: 'text' }],
  });
  const frame = (file: FileChange) => {
    const cs = heuristicCohorts([file]);
    const tokens = file.hunks[0]!.lines.map((line) => [{ text: line.slice(1), color: '#D4D4D4' }]);
    return draw({ ...review, cohorts: cs, comments: [] }, { ...ui, order: buildOrder(cs, [file]), cursor: 0, highlights: new Map([['b', tokens]]) }, 100, 20);
  };

  it('bands added and removed lines among unchanged ones', () => {
    expect(frame(plain([' a', '-b', '+c']))).toContain('\x1b[48;2;');
  });

  it('leaves a hunk that is all added, like a new file, unbanded', () => {
    expect(frame(plain(['+a', '+b', '+c']))).not.toContain('\x1b[48;2;');
  });
});

describe('click targets', () => {
  it('maps tree rows to steps, diff rows to hunk lines, and the bottom row to keys', () => {
    const view: Ui = { ...ui, cursor: 0, scroll: 0 };
    const frame = strip(draw(review, view, 120, 30)).split('\r\n');
    const hits = view.hits!;
    const layerRow = hits.tree.findIndex((h) => h?.kind === 'layer');
    expect(frame[layerRow]).toContain('1.1');
    const lineRow = hits.right.findIndex((h) => h?.kind === 'line' && h.index === 1);
    expect(frame[lineRow]).toContain('-return exp < now;');
    const mark = hits.keys.find((k) => k.key === 'm')!;
    expect(frame[29]!.slice(mark.from, mark.to)).toBe('m mark');
    expect(hits.keys.find((k) => k.key === 'j')).toBeDefined();
  });
});

describe('programStatus', () => {
  it('writes an OSC 7501 report with a base64 message', () => {
    const sequence = programStatus('done', '3 of 9 hunks to review');
    expect(sequence.startsWith('\x1b]7501;state=done:app=jury:msg=')).toBe(true);
    expect(sequence.endsWith('\x1b\\')).toBe(true);
    const msg = /msg=([^:\x1b]+)/.exec(sequence)![1]!;
    expect(Buffer.from(msg, 'base64').toString('utf8')).toBe('3 of 9 hunks to review');
  });

  it('keeps progress to working, in 0–100, and control characters out of the message', () => {
    expect(programStatus('working', 'x', 140)).toContain(':progress=100');
    expect(programStatus('done', 'x', 50)).not.toContain('progress');
    const msg = /msg=([^:\x1b]+)/.exec(programStatus('error', 'a\nb\tc'))![1]!;
    expect(Buffer.from(msg, 'base64').toString('utf8')).toBe('a b c');
    expect(programStatus('clear')).toBe('\x1b]7501;state=clear\x1b\\');
  });
});

describe('deliver', () => {
  const repoIn = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'jury-deliver-'));
    return { root: dir, commonDir: dir, linkedWorktree: false };
  };

  it.skipIf(process.platform === 'win32')('runs JURY_SEND_COMMAND with the notes on stdin and the agent pane in its environment', async () => {
    const repo = await repoIn();
    await rememberAgent(repo, { TMUX_PANE: '%7', HOME: '/not/a/pane/variable' });
    const out = path.join(repo.root, 'out.txt');
    process.env['JURY_SEND_COMMAND'] = `{ echo "$TMUX_PANE"; cat; } > '${out}'`;
    try {
      expect(await deliver(repo, 'the notes')).toEqual({ sent: true, how: 'JURY_SEND_COMMAND' });
    } finally {
      delete process.env['JURY_SEND_COMMAND'];
    }
    expect(await readFile(out, 'utf8')).toBe('%7\nthe notes');
  });

  it.skipIf(process.platform === 'win32')("never gives the command jury's own pane in place of the agent's", async () => {
    const repo = await repoIn();
    await rememberAgent(repo, { WEZTERM_PANE: '3' });
    const out = path.join(repo.root, 'out.txt');
    process.env['JURY_SEND_COMMAND'] = `echo "[$TMUX_PANE][$WEZTERM_PANE]" > '${out}'`;
    process.env['TMUX_PANE'] = '%jury';
    try {
      expect((await deliver(repo, 'x')).sent).toBe(true);
    } finally {
      delete process.env['JURY_SEND_COMMAND'];
      delete process.env['TMUX_PANE'];
    }
    expect(await readFile(out, 'utf8')).toBe('[][3]\n');
  });

  it('sends nothing through the command when the agent pane is not known, and forgets a pane when told by a caller with none', async () => {
    const repo = await repoIn();
    await rememberAgent(repo, { TMUX_PANE: '%7' });
    await rememberAgent(repo, {});
    process.env['JURY_SEND_COMMAND'] = 'exit 0';
    try {
      const result = await deliver(repo, 'the notes');
      expect(result.sent).toBe(false);
    } finally {
      delete process.env['JURY_SEND_COMMAND'];
    }
    expect(await readFile(path.join(repo.root, 'jury', 'notes.md'), 'utf8')).toBe('the notes');
  });

  it('saves the notes to a file, unsent, when there is no way to reach the agent', async () => {
    const repo = await repoIn();
    const result = await deliver(repo, 'the notes');
    expect(result.sent).toBe(false);
    expect(await readFile(path.join(repo.root, 'jury', 'notes.md'), 'utf8')).toBe('the notes');
  });
});

describe('takeMouse', () => {
  it('takes whole reports out and leaves the keys', () => {
    expect(takeMouse('j\x1b[<0;12;5Mk\x1b[<0;12;5m')).toEqual({
      keys: 'jk',
      reports: [
        { button: 0, x: 12, y: 5, pressed: true },
        { button: 0, x: 12, y: 5, pressed: false },
      ],
      rest: '',
    });
  });

  it('holds back a report cut off at the end of a read, so none of it reads as keys', () => {
    const first = takeMouse('j\x1b[<65;80;4');
    expect(first).toEqual({ keys: 'j', reports: [], rest: '\x1b[<65;80;4' });
    const second = takeMouse(first.rest + '0M');
    expect(second).toEqual({ keys: '', reports: [{ button: 65, x: 80, y: 40, pressed: true }], rest: '' });
  });

  it('holds back a read that ends at ESC [, before the < that marks a report', () => {
    const first = takeMouse('j\x1b[');
    expect(first).toEqual({ keys: 'j', reports: [], rest: '\x1b[' });
    expect(takeMouse(first.rest + '<65;80;40M')).toEqual({ keys: '', reports: [{ button: 65, x: 80, y: 40, pressed: true }], rest: '' });
    expect(takeMouse(first.rest + 'B').keys).toBe('\x1b[B');
  });

  it('leaves escape and arrow keys alone', () => {
    expect(takeMouse('\x1b[B\x1b')).toEqual({ keys: '\x1b[B\x1b', reports: [], rest: '' });
  });
});
