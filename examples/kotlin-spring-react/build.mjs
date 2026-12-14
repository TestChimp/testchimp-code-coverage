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

// The Spring app serves web/dist as static content, so it needs the page that loads the bundle.
import { writeFileSync } from 'node:fs';
writeFileSync('web/dist/index.html', '<!doctype html><div id="root"></div><script src="/app.js"></script>\n');
