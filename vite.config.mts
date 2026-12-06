import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { defineConfig, type Plugin } from 'vite';

/** The colour the editor draws its own icons in, on light and on dark themes. */
const INK = { light: '#424242', dark: '#C5C5C5' } as const;

/**
 * Write the loader icon once per theme.
 *
 * The tree draws an icon file as an image, and an image has no inherited text colour for
 * `currentColor` to take — it comes out black, invisible on a dark theme. So the art is kept
 * in one file and the themed copies are generated here, rather than written into
 * a storage folder at runtime: they ship inside the extension, where the editor is happy to
 * serve them and they exist before the first tree row is ever drawn.
 */
function themedLoaders(): Plugin {
  return {
    name: 'jury-themed-loaders',
    async closeBundle() {
      // A fresh build writes `jury` without the execute bit `npm link` gave it.
      await chmod('dist/jury.js', 0o755);
      const out = 'dist/loaders';
      await mkdir(out, { recursive: true });
      const source = await readFile('media/jury-loading.svg', 'utf8');
      for (const theme of ['light', 'dark'] as const) {
        await writeFile(`${out}/jury-loading-${theme}.svg`, source.replaceAll('currentColor', INK[theme]));
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const production = mode === 'production';

  return {
    plugins: [themedLoaders()],
    build: {
      // The extension, and `jury`, the terminal front end (src/tui), which never loads vscode.
      ssr: true,
      outDir: 'dist',
      target: 'node20',
      sourcemap: !production,
      minify: production,
      rolldownOptions: {
        input: { extension: 'src/extension.ts', jury: 'src/tui/main.ts' },
        // shiki is loaded from node_modules by the terminal front end only; bundling it would
        // put megabytes of grammars into the extension package.
        external: ['vscode', 'shiki'],
        output: {
          format: 'cjs',
          entryFileNames: '[name].js',
          banner: (chunk) => (chunk.name === 'jury' ? '#!/usr/bin/env node' : ''),
        },
      },
    },
    ssr: { noExternal: true },
  };
});
