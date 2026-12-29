import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const nodeBuiltins = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  'node:sqlite'
]);

const external = [...nodeBuiltins];

const commonBanner = {
  js: `import { createRequire as __agyCreateRequire } from 'node:module';\nconst require = __agyCreateRequire(import.meta.url);`
};

mkdirSync(join(root, 'dist'), { recursive: true });

await esbuild.build({
  entryPoints: [join(root, 'server', 'index.mjs')],
  outfile: join(root, 'dist', 'server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node22'],
  external,
  banner: commonBanner,
  define: {
    __AGY_ANALYTICS_VERSION__: JSON.stringify(pkg.version)
  },
  minify: false,
  sourcemap: false
});

await esbuild.build({
  entryPoints: [join(root, 'scripts', 'update-worker.mjs')],
  outfile: join(root, 'dist', 'update-worker.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node22'],
  external,
  banner: commonBanner,
  define: {
    __AGY_ANALYTICS_VERSION__: JSON.stringify(pkg.version)
  },
  minify: false,
  sourcemap: false
});

const serverSize = (statSync(join(root, 'dist', 'server.mjs')).size / 1024).toFixed(1);
const workerSize = (statSync(join(root, 'dist', 'update-worker.mjs')).size / 1024).toFixed(1);
console.log(`Built dist/server.mjs (${serverSize} KB) & dist/update-worker.mjs (${workerSize} KB) v${pkg.version}`);
