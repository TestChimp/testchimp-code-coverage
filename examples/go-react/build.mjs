// Bundles the React app with a linked source map. The collector fetches app.js.map from the served app
// (sourceMaps.from = "served"), so no source ever leaves this machine.
import { build } from 'esbuild';

await build({
  entryPoints: ['web/src/main.tsx'],
  bundle: true,
  outfile: 'web/dist/app.js',
  sourcemap: 'linked',
  sourcesContent: false,
  minify: false,
  treeShaking: false,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
});
