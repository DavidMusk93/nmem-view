#!/usr/bin/env node
// Session-expiry guard: an expired cookie must return the reader to the login
// screen instead of leaving a live-looking shell whose every read fails.
//
//   node scripts/auth-expiry-guard.mjs BASE STATE_DB [TOTP_SECRET]
//
// It signs in through the real OTP UI, expires the session out-of-band (the
// server's own state DB is the only honest way to do it fast), and then checks
// both ways the client can notice:
//
//   1. wake-up  – the tab becomes visible again, the app probes the session
//   2. click    – the user opens another memory, the read answers 401
//
// In both cases the login overlay must appear with the "expired" note, the
// stale article must not be presented as readable, and signing back in must
// return the reader to the memory they were on.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');

const [base, stateDb, secret] = process.argv.slice(2);
if (!base || !stateDb) throw new Error('provide base URL and state database path');
const totpSecret = secret || 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const sql = (query) => {
  // The state DB may live on the host that runs the server (usually it does);
  // STATE_DB_SSH=<host> runs the same statement over there.
  const options = ['-cmd', '.timeout 5000', stateDb, query];
  const remote = process.env.STATE_DB_SSH;
  return (remote
    ? execFileSync('ssh', ['-o', 'BatchMode=yes', remote, 'sqlite3', ...options])
    : execFileSync('sqlite3', options)
  ).toString().trim();
};

const fail = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fail.push(name);
};

// RFC 6238, SHA1 / 6 digits / 30s — the server accepts ±1 step.
function totp(secretB32, stepOffset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secretB32.replace(/[\s=-]/g, '').toUpperCase();
  let bits = '';
  for (const char of clean) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error(`invalid base32 secret: ${char}`);
    bits += value.toString(2).padStart(5, '0');
  }
  const key = Buffer.from(
    (bits.match(/.{8}/g) || []).map((byte) => parseInt(byte, 2)),
  );
  const step = Math.floor(Date.now() / 1000 / 30) + stepOffset;
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(step / 2 ** 32), 0);
  counter.writeUInt32BE(step % 2 ** 32, 4);
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[19] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 1e6).padStart(6, '0');
}

const expireSession = () => {
  try {
    sql('DELETE FROM sessions;');
    // The replay guard remembers the last accepted step; clear it so the same
    // 30-second window can sign in twice in one run.
    sql("DELETE FROM otp_state WHERE key = 'last_used_step';");
  } catch (error) {
    throw new Error(`cannot expire sessions in ${stateDb}: ${error.message}`);
  }
};

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const signIn = async (page) => {
  await page.waitForSelector('.otp-hidden-input', { timeout: 15000 });
  await page.click('.otp-boxes');
  const digits = totp(totpSecret);
  await page.type('.otp-hidden-input', digits, { delay: 25 });
  await page.waitForFunction(() => !document.querySelector('.auth-overlay'), { timeout: 15000 });
};

const waitForExpiredOverlay = async (page, label) => {
  try {
    await page.waitForFunction(
      () => document.querySelector('.auth-card[data-auth-expired="true"]') !== null,
      { timeout: 15000 },
    );
  } catch {
    check(`${label}: expired session returns to the login screen`, false, 'no expired overlay');
    return false;
  }
  const state = await page.evaluate(() => ({
    note: document.querySelector('.auth-subtitle')?.textContent?.trim() ?? '',
    shell: !!document.querySelector('.app-shell'),
    pill: document.querySelector('.live-pill')?.textContent?.trim() ?? null,
    bubble: !!document.querySelector('.reading-progress'),
  }));
  check(`${label}: expired session returns to the login screen`, true);
  check(`${label}: the login screen says why it appeared`, state.note.includes('会话已过期'), state.note);
  check(`${label}: the authenticated shell is torn down`, !state.shell && !state.pill && !state.bubble);
  return true;
};

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });

  expireSession();
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  check(
    'a session-less first visit lands on the OTP screen',
    (await page.$('.otp-hidden-input')) !== null,
  );

  await signIn(page);
  await page.waitForSelector('.memory-card[data-id]');
  await page.waitForSelector('.detail-markdown-panel');
  const first = await page.evaluate(() => ({
    id: document.querySelector('.memory-card.selected')?.getAttribute('data-id') ?? '',
    path: decodeURIComponent(location.pathname),
    body: document.querySelector('.detail-markdown-panel')?.textContent?.length ?? 0,
    pill: document.querySelector('.live-pill')?.className ?? '',
  }));
  check('signed in: the reader shows a memory body', first.id !== '' && first.body > 200, `${first.id} ${first.body} chars`);
  check('signed in: the live pill reports the stream', first.pill.includes('online'), first.pill);

  // ---- 1. the tab wakes up with a dead cookie -------------------------------
  expireSession();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await waitForExpiredOverlay(page, 'wake-up');

  // ---- signing back in returns the reader to where it was -------------------
  await signIn(page);
  await page.waitForSelector('.memory-card.selected');
  await page.waitForSelector('.detail-markdown-panel');
  const restored = await page.evaluate(() => ({
    id: document.querySelector('.memory-card.selected')?.getAttribute('data-id') ?? '',
    path: decodeURIComponent(location.pathname),
    body: document.querySelector('.detail-markdown-panel')?.textContent?.length ?? 0,
  }));
  check('re-login restores the same memory', restored.id === first.id, `${restored.id} vs ${first.id}`);
  check('re-login restores the same URL', restored.path === first.path, restored.path);
  check('re-login reloads the body', restored.body > 200, `${restored.body} chars`);

  try {
    await page.waitForFunction(
      () => document.querySelector('.live-pill')?.classList.contains('online') === true,
      { timeout: 15000 },
    );
    check('re-login reopens the live stream', true);
  } catch {
    const pill = await page.evaluate(() => document.querySelector('.live-pill')?.className ?? 'missing');
    check('re-login reopens the live stream', false, pill);
  }

  // ---- 2. a read notices the dead cookie first ------------------------------
  expireSession();
  const other = await page.evaluate((current) => {
    const card = Array.from(document.querySelectorAll('.memory-card[data-id]')).find(
      (node) => node.getAttribute('data-id') !== current,
    );
    return card?.getAttribute('data-id') ?? '';
  }, first.id);
  if (!other) throw new Error('fixture needs a second memory');
  await page.click(`.memory-card[data-id="${other}"]`);
  await waitForExpiredOverlay(page, 'click');
  const afterClick = await page.evaluate(() => ({
    path: decodeURIComponent(location.pathname),
    body: document.querySelector('.detail-markdown-panel')?.textContent?.length ?? 0,
  }));

  const sessionAfter = sql('SELECT COUNT(*) FROM sessions;');
  check('no session is forged by the client to survive expiry', sessionAfter === '0', `server rows ${sessionAfter}`);

  // ---- and the client is usable again, on the memory the click asked for -----
  await signIn(page);
  await page.waitForSelector('.detail-markdown-panel');
  const recovered = await page.evaluate(() => ({
    id: document.querySelector('.memory-card.selected')?.getAttribute('data-id') ?? '',
    path: decodeURIComponent(location.pathname),
    body: document.querySelector('.detail-markdown-panel')?.textContent?.length ?? 0,
  }));
  check('signing in after the failed read works', recovered.body > 200, `${recovered.body} chars`);
  check(
    'the read that failed is honoured after signing in',
    recovered.id === other,
    `${recovered.id} vs ${other}${afterClick.path !== recovered.path ? ` (failed click on ${afterClick.path})` : ''}`,
  );
} catch (error) {
  console.error('guard error:', error);
  fail.push('guard crashed');
} finally {
  await browser.close();
  if (fail.length > 0) {
    console.error(`\n${fail.length} auth-expiry check(s) failed`);
    process.exit(1);
  }
  console.log('\nauth-expiry guard passed');
}
