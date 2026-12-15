// Resolve puppeteer-core (and Chrome) for the browser guards, or say what to install.
//
// The guards need a driver but the crate must not depend on one, so the module
// is resolved lazily. It is looked up in this order:
//
//   1. PUPPETEER_MODULE / PUPPETEER_CORE — what CI sets (…/node_modules/puppeteer-core)
//   2. .tmp/ui/node_modules/puppeteer-core — where scripts/ci-local.sh installs it
//   3. puppeteer-core — a normal resolution from the repository
//
// A bare `require('puppeteer-core')` used to be the only path, so every fresh
// machine failed `scripts/ci-local.sh --with-ui` with a MODULE_NOT_FOUND stack
// trace before a single check ran.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const repoDriverPath = resolve(repo, '.tmp/ui/node_modules/puppeteer-core');

export function loadPuppeteer() {
  const require = createRequire(import.meta.url);
  const candidates = [
    process.env.PUPPETEER_MODULE,
    process.env.PUPPETEER_CORE,
    repoDriverPath,
    'puppeteer-core',
  ].filter(Boolean);

  const misses = [];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (err) {
      misses.push(`  ${candidate} — ${err.code ?? err.message}`);
    }
  }

  throw new Error(
    [
      'puppeteer-core is not available to the browser guards. Tried:',
      ...misses,
      '',
      'Install it once (scripts/ci-local.sh does this automatically):',
      '  npm i --prefix .tmp/ui --no-save puppeteer-core',
      'or point PUPPETEER_MODULE at an existing copy:',
      '  PUPPETEER_MODULE=/path/to/node_modules/puppeteer-core',
    ].join('\n'),
  );
}

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const LINUX_CHROME = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

// Chrome is launched through an explicit path, so mirror the driver lookup:
// CHROME_PATH when set, else the macOS bundle, else the Linux binary names.
export function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  if (existsSync(MAC_CHROME)) return MAC_CHROME;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of LINUX_CHROME) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return MAC_CHROME;
}
