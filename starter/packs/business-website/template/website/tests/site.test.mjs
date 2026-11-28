// The site's own checks: `npm test`, and in CI the check `site-checks`. No dependencies, only node:test.
// A mistake that can come back gets a check here, in the same pull request that fixes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pages = readdirSync(root).filter((f) => f.endsWith('.html')).sort();
const SCHEME = /^[a-z][a-z0-9+.-]*:/i; // https:, tel:, mailto:
const MAX_IMAGE = 200 * 1024;
const MAX_PAGE = 1024 * 1024;

/** The values of one attribute on one tag (or any tag, with tag = '[a-z][a-z0-9]*'). */
function attrs(html, tag, attr) {
  const re = new RegExp(`<${tag}\\b[^>]*?\\s${attr}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'gi');
  return [...html.matchAll(re)].map((m) => m[2] ?? m[3]);
}
const pathOf = (u) => u.split('#')[0].split('?')[0];

test('there is a home page', () => {
  assert.ok(pages.includes('index.html'), 'index.html is missing');
});

for (const page of pages) {
  const html = readFileSync(join(root, page), 'utf8');

  test(`${page}: what a browser and a search engine need`, () => {
    assert.match(html, /^<!doctype html>/i, 'the page starts with <!doctype html>');
    assert.match(html, /<html\b[^>]*\slang="[a-z]{2}(-[A-Za-z]{2})?"/, '<html> has lang');
    assert.match(html, /<html\b[^>]*\sdir="(ltr|rtl)"/, '<html> has dir, ltr or rtl');
    assert.match(html, /<meta charset="utf-8">/i, 'the page says it is utf-8');
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/, 'the viewport line for phones');
    const title = /<title>([^<]*)<\/title>/.exec(html)?.[1].trim() ?? '';
    assert.ok(title.length >= 5 && title.length <= 60, `the title is 5 to 60 characters, now ${title.length}: "${title}"`);
    const description = /<meta name="description" content="([^"]*)">/.exec(html)?.[1] ?? '';
    assert.ok(description.length >= 30 && description.length <= 155, `the description is 30 to 155 characters, now ${description.length}`);
    assert.equal((html.match(/<h1\b/gi) ?? []).length, 1, 'exactly one <h1>');
    assert.doesNotMatch(html, /lorem ipsum/i, 'no placeholder Latin');
  });

  test(`${page}: every image says what is in it`, () => {
    for (const img of html.match(/<img\b[^>]*>/gi) ?? []) assert.match(img, /\salt="[^"]+"/, `${img} needs alt text`);
  });

  test(`${page}: nothing loads from another site, and no path starts with /`, () => {
    for (const tag of ['script', 'img', 'iframe', 'source', 'video', 'audio', 'embed']) {
      for (const src of attrs(html, tag, 'src')) {
        assert.ok(!SCHEME.test(src) && !src.startsWith('//'), `<${tag} src="${src}"> loads from another site. Only with the owner's approval, and then this test changes in the same pull request`);
      }
    }
    for (const href of attrs(html, 'link', 'href')) {
      assert.ok(!SCHEME.test(href) && !href.startsWith('//'), `<link href="${href}"> loads from another site`);
    }
    for (const u of [...attrs(html, 'a', 'href'), ...attrs(html, 'link', 'href'), ...attrs(html, 'img', 'src'), ...attrs(html, 'script', 'src')]) {
      assert.ok(!u.startsWith('/'), `"${u}" starts with /. On GitHub Pages the site lives under /<repo>/: use a relative path`);
    }
  });

  test(`${page}: every link inside the site points to something`, () => {
    const ids = new Set(attrs(html, '[a-z][a-z0-9]*', 'id'));
    for (const href of attrs(html, 'a', 'href')) {
      if (/^tel:/i.test(href)) { assert.match(href, /^tel:\+?\d{6,15}$/, `"${href}": a phone link is digits only`); continue; }
      if (SCHEME.test(href)) continue;
      if (href.startsWith('#')) { assert.ok(href.length > 1 && ids.has(href.slice(1)), `"${href}" points to no id on the page`); continue; }
      const path = pathOf(href);
      const target = path === '' || path === './' || path.endsWith('/') ? join(root, path, 'index.html') : join(root, path);
      assert.ok(existsSync(target), `"${href}" points to a file that does not exist`);
    }
  });

  test(`${page}: light enough for a phone on mobile data`, () => {
    let size = Buffer.byteLength(html);
    for (const u of [...attrs(html, 'link', 'href'), ...attrs(html, 'img', 'src')]) {
      const file = join(root, pathOf(u));
      assert.ok(existsSync(file), `"${u}" does not exist`);
      size += statSync(file).size;
    }
    assert.ok(size <= MAX_PAGE, `the page with its styles and images is ${Math.round(size / 1024)} KB, more than ${MAX_PAGE / 1024} KB`);
  });
}

test('every image is under 200 KB', () => {
  const dir = join(root, 'images');
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter((e) => !e.startsWith('.'))) {
    const size = statSync(join(dir, f)).size;
    assert.ok(size <= MAX_IMAGE, `images/${f} is ${Math.round(size / 1024)} KB: resize it to at most 1600 pixels wide and under 200 KB`);
  }
});
