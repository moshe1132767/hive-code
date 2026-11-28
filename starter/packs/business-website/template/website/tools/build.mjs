// npm run build: what GitHub Pages publishes, in _site/. Only the site's own files: the pages, the styles, the images,
// robots.txt, sitemap.xml and the icon. Never docs/, tests/, tools/ or anything hidden.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '_site');
const EXTRA = new Set(['robots.txt', 'sitemap.xml', 'favicon.ico', 'favicon.png']);

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
const copied = [];
for (const f of readdirSync(root)) {
  if (/\.(html|css)$/.test(f) || EXTRA.has(f)) { cpSync(join(root, f), join(out, f)); copied.push(f); }
}
if (existsSync(join(root, 'images'))) {
  cpSync(join(root, 'images'), join(out, 'images'), { recursive: true, filter: (src) => !basename(src).startsWith('.') });
  copied.push('images/');
}
console.log(`_site/: ${copied.join(', ')}`);
