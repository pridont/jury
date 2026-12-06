import * as path from 'node:path';
import type { BundledLanguage, BundledTheme } from 'shiki' with { 'resolution-mode': 'import' };
import type { Hunk } from '../model/types.js';

/** A run of text in one colour: `#rrggbb`, or none for the terminal's own. */
export type Token = { text: string; color?: string };

/** Any Shiki theme name. A light terminal wants a light one, such as `light-plus`. */
const THEME = (process.env['JURY_THEME'] || 'dark-plus') as BundledTheme;

type Shiki = typeof import('shiki', { with: { 'resolution-mode': 'import' } });
type Highlighter = Awaited<ReturnType<Shiki['createHighlighter']>>;

let shiki: Promise<{ module: Shiki; highlighter: Highlighter }> | null = null;
const languages = new Map<string, Promise<boolean>>();

/** Shiki is loaded on first use: a review grouped by file should not wait for grammars. */
function load(): Promise<{ module: Shiki; highlighter: Highlighter }> {
  shiki ??= import('shiki').then(async (module) => ({
    module,
    highlighter: await module.createHighlighter({ themes: [THEME], langs: [] }),
  }));
  return shiki;
}

/** The grammar for a file: by extension, else by name (Dockerfile, Makefile). */
function languageOf(module: Shiki, file: string): BundledLanguage | null {
  const ext = path.extname(file).slice(1).toLowerCase();
  const name = path.basename(file).toLowerCase();
  for (const id of [ext, name]) if (id && id in module.bundledLanguages) return id as BundledLanguage;
  return null;
}

/**
 * Colours for each line of a hunk, by its index in `hunk.lines`, or null when the file's
 * language is unknown. The old and new sides are highlighted as separate texts, so a removed
 * line is read with the lines that surrounded it, not with the ones that replaced it. A hunk
 * starts mid-file, so a block comment open above it is not known to be one.
 */
export async function highlightHunk(hunk: Hunk): Promise<Token[][] | null> {
  if (hunk.kind !== 'text') return null;
  const { module, highlighter } = await load();
  const lang = languageOf(module, hunk.path);
  if (!lang) return null;

  let loaded = languages.get(lang);
  if (!loaded) {
    loaded = highlighter.loadLanguage(lang).then(
      () => true,
      () => false,
    );
    languages.set(lang, loaded);
  }
  if (!(await loaded)) return null;

  const side = (keep: string) => hunk.lines.filter((line) => line[0] === ' ' || line[0] === keep).map((line) => line.slice(1));
  const tokens = (lines: string[]) =>
    highlighter
      .codeToTokensBase(lines.join('\n'), { lang, theme: THEME })
      .map((line) => line.map((token): Token => (token.color ? { text: token.content, color: token.color } : { text: token.content })));
  const old = tokens(side('-'));
  const now = tokens(side('+'));

  let o = 0;
  let n = 0;
  return hunk.lines.map((line) => {
    if (line[0] === '-') return old[o++] ?? [];
    if (line[0] === '+') return now[n++] ?? [];
    if (line[0] === ' ') {
      o += 1;
      return now[n++] ?? [];
    }
    return [{ text: line }];
  });
}
