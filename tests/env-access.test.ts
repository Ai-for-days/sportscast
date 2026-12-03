// Non-public env values must be read through process.env, not import.meta.env.
//
// Why this is a test and not a comment: Astro 6 stabilizes
// `experimental.staticImportMetaEnv`, so import.meta.env values are INLINED at
// build time and are no longer rewritten into a runtime process.env lookup.
// Two things follow, and both are quiet failures rather than loud ones:
//
//   1. A secret read that way is baked into the build output, so rotating it
//      needs a rebuild, and anything that pulls the module into a client bundle
//      publishes it.
//   2. A DYNAMIC read -- import.meta.env[name] -- cannot be substituted at all,
//      so it silently becomes undefined. The admin readiness and validation
//      pages are built on exactly that shape and would have reported every
//      credential missing.
//
// Only Vite's own build-time flags and PUBLIC_ names, which are meant to be
// inlined and are safe in the browser, may stay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

const SRC = new URL('../src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const ALLOWED_STATIC = /^(PROD|DEV|SSR|MODE|BASE_URL|SITE|ASSETS_PREFIX|PUBLIC_[A-Z0-9_]+)$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|astro|mjs|js)$/.test(e)) out.push(p);
  }
  return out;
}

/** Strip comments so a line that only DISCUSSES import.meta.env does not fail. */
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '').replace(/([^:])\/\/.*$/gm, '$1');
}

test('no non-public value is read through import.meta.env', () => {
  const offenders: string[] = [];
  for (const file of walk(SRC)) {
    const code = stripComments(readFileSync(file, 'utf8'));
    const rel = file.slice(SRC.length).split(sep).join('/');

    // Static: import.meta.env.NAME
    for (const m of code.matchAll(/import\.meta\.env\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (!ALLOWED_STATIC.test(m[1])) offenders.push(`${rel}: import.meta.env.${m[1]}`);
    }
    // Dynamic: import.meta.env[...] in any of its spellings, which inlining
    // cannot reach even for a PUBLIC_ name.
    for (const m of code.matchAll(/import\.meta[^\n;]{0,30}\.env\s*\??\.?\[/g)) {
      offenders.push(`${rel}: dynamic ${m[0].trim()}`);
    }
  }
  assert.deepEqual(offenders, [], `read these through process.env instead:\n  ${offenders.join('\n  ')}`);
});

test('the two deliberate exceptions are still exactly that', () => {
  const auth = readFileSync(new URL('../src/lib/admin-auth.ts', import.meta.url), 'utf8');
  // Vite's own build flag, correct to inline.
  assert.match(auth, /!import\.meta\.env\.PROD/);
  const carto = readFileSync(new URL('../src/lib/client/carto-basemap.ts', import.meta.url), 'utf8');
  // A PUBLIC_ key in a browser module: process.env does not exist there.
  assert.match(carto, /import\.meta\.env\.PUBLIC_CARTO_BASEMAP_KEY/);
});
