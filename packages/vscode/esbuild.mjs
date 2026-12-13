import * as esbuild from 'esbuild';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWatch = process.argv.includes('--watch');
const isMinify = !process.argv.includes('--no-minify');

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  entryPoints: [path.join(__dirname, 'src', 'extension.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'dist', 'extension.js'),
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: false,
  minify: isMinify,
  logLevel: 'info',
  metafile: true,
};

if (isWatch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log('[hyperskill-anywhere] Watching for changes...');
} else {
  const result = await esbuild.build(buildOptions);
  const outputs = result.metafile?.outputs ?? {};
  for (const [outFile, meta] of Object.entries(outputs)) {
    const kb = (meta.bytes / 1024).toFixed(1);
    console.log(`[hyperskill-anywhere] Bundled ${outFile} (${kb} KiB)`);
  }
}
