#!/usr/bin/env node
// Session-expiry guard: an expired session must return the reader to the login
// screen instead of leaving a live-looking shell whose every read answers 401.
//
//   node scripts/auth-expiry-guard.mjs BASE [TOTP_SECRET]
//
// Expiry is simulated the way the server sees it: the browser keeps a session
// cookie whose token no longer matches a row (exactly what the idle window
// leaves behind). Nothing in the server's state database is touched, so the
// same guard can run against a deployed instance without disturbing anyone
// else's session.
//
// It signs in through the real OTP UI and then checks both ways the client can
// notice a dead session:
//
//   1. wake-up – the tab becomes visible again, the app probes the session
//   2. read    – the user opens another memory, the request answers 401
//
// In both cases the login overlay must appear with the "expired" note, the
// authenticated shell must be gone, and signing back in must return the reader
// to the memory it was on.
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');

const [base, secretArg] = process.argv.slice(2);
if (!base) throw new Error('provide the base URL');
const totpSecret = secretArg || 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sessionCookie = process.env.SESSION_COOKIE || 'nmem_view_session';
const periodMs = 30_000;

const fail = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fail.push(name);
};

// RFC 6238, SHA1 / 6 digits / 30s — the server accepts ±1 step.
function totp(secretB32, step) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secretB32.replace(/[\s=-]/g, '').toUpperCase();
  let bits = '';
  for (const char of clean) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error(`invalid base32 secret: ${char}`);
    bits += value.toString(2).padStart(5, '0');
  }
  const key = Buffer.from((bits.match(/.{8}/g) || []).map((byte) => parseInt(byte, 2)));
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

const currentStep = () => Math.floor(Date.now() / periodMs);

// The server accepts a code only once per 30-second step and only within ±1
// step of now, so consecutive sign-ins have to walk forward through the window.
let consumedStep = 0;
const nextSignInStep = async () => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const now = currentStep();
    const candidate = [now - 1, now, now + 1].find((step) => step > consumedStep);
    if (candidate !== undefined) {
      consumedStep = candidate;
      return candidate;
    }
    const waitMs = (consumedStep + 1) * periodMs - Date.now() + 250;
    await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(waitMs, 250), periodMs)));
  }
  throw new Error('no unused TOTP step available');
};

const signIn = async (page, budgetMs = 70_000) => {
  await page.waitForSelector('.otp-hidden-input', { timeout: 15000 });
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const step = await nextSignInStep();
    await page.click('.otp-boxes');
    await page.type('.otp-hidden-input', totp(totpSecret, step), { delay: 25 });
    try {
      await page.waitForFunction(() => !document.querySelector('.auth-overlay'), { timeout: 10000 });
      return;
    } catch {
      // Rejected: the server has already consumed this step (an earlier run, or
      // this 30s window). The field clears itself; nextSignInStep walks forward
      // and, if it must, waits for the window to roll over.
      await page.waitForSelector('.otp-hidden-input', { timeout: 5000 });
    }
  }
  throw new Error(`OTP sign-in failed within ${budgetMs}ms`);
};

const expireSession = async (page) => {
  const cookies = await page.cookies();
  const session = cookies.find((cookie) => cookie.name === sessionCookie);
  if (!session) throw new Error(`no ${sessionCookie} cookie to expire`);
  // A token with no matching row is exactly what the idle window produces.
  await page.setCookie({
    name: session.name,
    value: 'expired-session-guard',
    domain: session.domain,
    path: session.path,
    httpOnly: session.httpOnly,
    secure: session.secure,
    sameSite: session.sameSite,
  });
};

const readShell = (page) =>
  page.evaluate(() => ({
    id: document.querySelector('.memory-card.selected')?.getAttribute('data-id') ?? '',
    path: decodeURIComponent(location.pathname),
    body: document.querySelector('.detail-markdown-panel')?.textContent?.length ?? 0,
    pill: document.querySelector('.live-pill')?.className ?? '',
  }));

const waitForExpiredOverlay = async (page, label) => {
  try {
    await page.waitForFunction(
      () => document.querySelector('.auth-card[data-auth-expired="true"]') !== null,
      { timeout: 15000 },
    );
  } catch {
    check(`${label}: an expired session returns to the login screen`, false, 'no expired overlay');
    return false;
  }
  const state = await page.evaluate(() => ({
    note: document.querySelector('.auth-subtitle')?.textContent?.trim() ?? '',
    shell: !!document.querySelector('.app-shell'),
    pill: document.querySelector('.live-pill')?.textContent?.trim() ?? null,
    progress: !!document.querySelector('.reading-progress'),
  }));
  check(`${label}: an expired session returns to the login screen`, true);
  check(`${label}: the login screen says why it appeared`, state.note.includes('会话已过期'), state.note);
  check(`${label}: the authenticated shell is torn down`, !state.shell && !state.pill && !state.progress);
  return true;
};

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });

  await page.goto(base, { waitUntil: 'domcontentloaded' });
  // Wait for the app to mount before deciding what it mounted as; over a
  // network a bare domcontentloaded can still be showing the boot skeleton.
  await page.waitForFunction(
    () =>
      document.querySelector('.otp-hidden-input') !== null ||
      document.querySelector('.memory-card[data-id]') !== null,
    { timeout: 20000 },
  );
  check(
    'a session-less first visit lands on the OTP screen',
    (await page.$('.otp-hidden-input')) !== null,
  );

  await signIn(page);
  await page.waitForSelector('.memory-card[data-id]');
  await page.waitForSelector('.detail-markdown-panel');
  const first = await readShell(page);
  check('signed in: the reader shows a memory body', first.id !== '' && first.body > 200, `${first.id} ${first.body} chars`);
  check('signed in: the live pill reports the stream', first.pill.includes('online'), first.pill);

  // ---- 1. the tab wakes up with a dead session ------------------------------
  await expireSession(page);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await waitForExpiredOverlay(page, 'wake-up');

  // ---- signing back in returns the reader to where it was -------------------
  await signIn(page);
  await page.waitForSelector('.memory-card.selected');
  await page.waitForSelector('.detail-markdown-panel');
  const restored = await readShell(page);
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

  // ---- 2. a read notices the dead session first -----------------------------
  await expireSession(page);
  const other = await page.evaluate((current) => {
    const card = Array.from(document.querySelectorAll('.memory-card[data-id]')).find(
      (node) => node.getAttribute('data-id') !== current,
    );
    return card?.getAttribute('data-id') ?? '';
  }, first.id);
  if (!other) throw new Error('fixture needs a second memory');
  await page.click(`.memory-card[data-id="${other}"]`);
  await waitForExpiredOverlay(page, 'read');
  const afterClick = await page.evaluate(() => decodeURIComponent(location.pathname));

  // ---- and the intent that failed is honoured after signing in ---------------
  await signIn(page);
  await page.waitForSelector('.detail-markdown-panel');
  const recovered = await readShell(page);
  check('signing in after the failed read works', recovered.body > 200, `${recovered.body} chars`);
  check(
    'the read that failed is honoured after signing in',
    recovered.id === other,
    `${recovered.id} vs ${other}${afterClick !== recovered.path ? ` (went to ${afterClick})` : ''}`,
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
