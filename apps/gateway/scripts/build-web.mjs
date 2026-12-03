import { build } from 'esbuild';
import { mkdir, copyFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const gateway = fileURLToPath(new URL('../', import.meta.url));
const output = fileURLToPath(new URL('../../../web/assets/', import.meta.url));
await mkdir(output, { recursive: true });

// Mermaid's public core registers many lazy diagrams. The renderer accepts only
// flowchart + dagre, so do not ship unrelated graph engines, icons or math fonts.
const flowchartsOnly = {
  name: 'priya-flowcharts-only',
  setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => {
      if (args.kind !== 'dynamic-import' || !args.importer.replaceAll('\\', '/').includes('/node_modules/mermaid/')) return;
      if (/\/(?:flowDiagram|dagre)-[^/]+\.mjs$/.test(args.path)) return;
      return { path: args.path, namespace: 'unsupported-mermaid-feature' };
    });
    builder.onLoad({ filter: /.*/, namespace: 'unsupported-mermaid-feature' }, () => ({
      contents: 'export const diagram = {}; export default function unsupported() { throw new Error("Unsupported diagram feature"); }',
      loader: 'js',
    }));
  },
};

for (const [entry, name, plugins] of [
  ['rich-renderer.ts', 'rich.js', []],
  ['diagram-renderer.ts', 'diagram.js', [flowchartsOnly]],
  ['chart-renderer.ts', 'chart.js', []],
]) {
  const result = await build({
    absWorkingDir: gateway,
    entryPoints: [path.join(gateway, 'ui', entry)],
    outfile: path.join(output, name),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'eof',
    sourcemap: false,
    metafile: true,
    splitting: false,
    plugins,
    logLevel: 'warning',
  });
  // Ensure the assets route never needs undocumented chunks or CDN resources.
  for (const item of Object.values(result.metafile.outputs)) {
    if (item.imports.length) throw new Error(`${name} unexpectedly contains external imports`);
  }
  const bytes = (await readFile(path.join(output, name))).length;
  console.log(`${name}: ${Math.round(bytes / 1024)} KiB`);
}
await copyFile(path.join(gateway, 'ui', 'rich-content.css'), path.join(output, 'rich.css'));
console.log(`Rich chat assets built in ${output}`);
