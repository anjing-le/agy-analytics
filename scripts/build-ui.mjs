import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const result = await esbuild.build({
  entryPoints: [join(root, 'ui', 'app.js')],
  bundle: true,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  define: {
    __AGY_ANALYTICS_VERSION__: JSON.stringify(pkg.version)
  },
  write: false
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
// Verify valid JavaScript syntax before embedding
new Function(jsCode);

const template = readFileSync(join(root, 'ui', 'template.html'), 'utf8');
const marker = '<!--__BUNDLE_SCRIPT__-->';
const idx = template.indexOf(marker);
if (idx < 0) throw new Error('Missing bundle script placeholder in ui/template.html');

// Never use String.prototype.replace(str, replacementString) because $`, $', $& corrupt JS!
const html = template.slice(0, idx) + '<script>' + jsCode + '</script>' + template.slice(idx + marker.length);

mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist', 'app.html'), html, 'utf8');
console.log(`Built dist/app.html v${pkg.version} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB, syntax verified)`);
