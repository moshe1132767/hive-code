#!/usr/bin/env node
// The hosted consent (install.sh consent_text_hosted, the app's hostedConsent* strings) as JSON, for the website that
// shows it before its "start my company" button: what the owner accepts there is what the room's installer records
// (--hosted --accept-full-access) and what the app would have shown. One source: the installer's own text.
//   node scripts/hosted-consent.mjs            {"version": "...", "en": {...}, "he": {...}}
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function hostedConsent(installSh = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'install.sh'), 'utf8')) {
  const fn = installSh.slice(installSh.indexOf('consent_text_hosted() {'));
  const version = /^HOSTED_CONSENT_VERSION='([^']+)'$/m.exec(installSh)?.[1];
  if (!version) throw new Error('no HOSTED_CONSENT_VERSION in install.sh');
  const out = { version };
  for (const lang of ['en', 'he']) {
    const m = new RegExp(`<<'CONSENT_${lang}'\\n([\\s\\S]*?)\\nCONSENT_${lang}\\n`).exec(fn);
    if (!m) throw new Error(`no hosted consent in ${lang}`);
    const [title, intro, commands, claude, versions, accept, termsTitle, terms, ...rest] = m[1].split('\n');
    if (!terms || rest.length) throw new Error(`hosted consent in ${lang}: 8 lines expected`);
    out[lang] = { title, intro, items: [commands, claude, versions], accept, termsTitle, terms };
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(hostedConsent(), null, 2));
