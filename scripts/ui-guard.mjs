#!/usr/bin/env node
// Optional UI regression guard for nmem-view.
//
//   npm i --prefix .tmp/ui puppeteer-core   # once, or set PUPPETEER_MODULE=…/node_modules/puppeteer-core
//   node scripts/ui-guard.mjs http://127.0.0.1:8789/nmem-view [memory-path]
//
// It asserts the layout invariants that have actually broken before:
//   1. the reader opens without a blank band between title and article
//      (hero used to be stretched to the outline's height)
//   2. the selected list card keeps its title/excerpt (a flex item with
//      `overflow: hidden` used to shrink to its meta row)
//   3. a 390px viewport has no horizontal overflow and the reader sheet shows
//      its "back to list" affordance
//
// The module is resolved lazily so the repository does not depend on a browser
// driver for normal builds; see scripts/puppeteer-driver.mjs for the search order.
import { loadPuppeteer, chromePath } from './puppeteer-driver.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8789/nmem-view').replace(/\/$/, '');
const memoryPath = process.argv[3] || '';
const chrome = chromePath();

const fail = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fail.push(name);
};

const puppeteer = loadPuppeteer();
const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: 'new',
  args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
});

try {
  // Phones deliberately land on the list — the reader is a sheet the reader opens
  // by tapping a memory (b0a8ef2), so the phone assertions below cannot assume a
  // reader is already mounted. Desktop still auto-selects on load.
  const openPhoneReader = async (p) => {
    const sheetLeft = () =>
      p.evaluate(() => {
        const pane = document.querySelector('.main-pane');
        if (!pane) return null;
        return Math.round(new DOMMatrixReadOnly(getComputedStyle(pane).transform).m41);
      });
    let left = await sheetLeft();
    if (left !== null && Math.abs(left) < 1) return;
    await p.waitForSelector('.memory-card', { timeout: 15000 });
    await p.evaluate(() => {
      document
        .querySelector('.memory-card')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    try {
      await p.waitForFunction(
        () => {
          const pane = document.querySelector('.main-pane');
          if (!pane) return false;
          return Math.abs(new DOMMatrixReadOnly(getComputedStyle(pane).transform).m41) < 1;
        },
        { timeout: 15000 },
      );
    } catch {
      left = await sheetLeft();
      throw new Error(`phone reader sheet never slid on-screen (left ${left}px)`);
    }
    // let the slide settle so the layout checks measure the resting sheet
    await new Promise((r) => setTimeout(r, 500));
  };

  // --- first paint -------------------------------------------------------
  // The bundle is ~250KB gzipped; index.html must ship a boot skeleton (and the
  // pre-mount theme script) so the first paint is never a blank canvas.
  {
    const html = await (await fetch(`${base}/`)).text();
    check('index.html ships a boot skeleton', html.includes('nv-boot') && html.includes('nv-skel'));
    check('index.html resolves the theme before paint', html.includes('nmem_view_theme'));
  }

  // --- desktop -----------------------------------------------------------
  const page = await browser.newPage();
  // headless freezes animation timelines; the app honours this media query
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await page.setViewport({ width: 2020, height: 1100 });
  await page.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 800));

  const desk = await page.evaluate(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), height: Math.round(r.height) };
    };
    const card = document.querySelector('.memory-card.selected') || document.querySelector('.memory-card');
    return {
      hero: rect('.detail-hero'),
      article: rect('.detail-markdown-panel'),
      card: card
        ? {
            height: Math.round(card.getBoundingClientRect().height),
            titleHeight: Math.round(
              card.querySelector('.memory-card-title')?.getBoundingClientRect().height ?? 0,
            ),
          }
        : null,
    };
  });

  check(
    'hero is not stretched by the rail',
    desk.hero && desk.hero.height < 260,
    `hero height ${desk.hero?.height}px`,
  );
  check(
    'no blank band before the article',
    desk.article && desk.hero && desk.article.top - (desk.hero.top + desk.hero.height) < 80,
    `article top ${desk.article?.top}px vs hero bottom ${desk.hero && desk.hero.top + desk.hero.height}`,
  );
  check(
    'selected card keeps its title',
    desk.card && desk.card.height > 90 && desk.card.titleHeight > 0,
    `card ${desk.card?.height}px, title ${desk.card?.titleHeight}px`,
  );

  // --- replica freshness is visible (a frozen upstream must not look normal)
  const freshness = await page.evaluate(() => {
    const el = document.querySelector('.freshness');
    return el ? { text: el.textContent?.trim(), stale: el.classList.contains('stale') } : null;
  });
  check(
    'sidebar shows when the replica was last written',
    !!freshness && /更新于|代际 #\d+/.test(freshness.text ?? ''),
    freshness ? `${freshness.text}${freshness.stale ? ' (stale)' : ''}` : 'missing',
  );

  // --- degraded replica is labelled (relations come from the replica) ----
  const health = await (await fetch(`${base}/api/health`)).json();
  const degraded = Boolean(health.edge_sync?.degraded);
  const syncNote = await page.evaluate(() => document.querySelector('.rail-sync-note')?.textContent?.trim() ?? null);
  check(
    'a degraded replica is labelled where relations are shown',
    degraded ? Boolean(syncNote) : true,
    degraded ? `edge_sync degraded → ${syncNote ?? 'note missing'}` : 'edge_sync healthy or unreachable',
  );

  // --- usage record (local only) ----------------------------------------
  const usage = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const cards = Array.from(document.querySelectorAll('.memory-card'));
    cards[0]?.click();
    await wait(500);
    cards[1]?.click();
    await wait(600);
    // palette: recent group must be present with an empty query
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    await wait(350);
    const paletteHints = Array.from(document.querySelectorAll('.palette-item .palette-hint')).map((n) => n.textContent);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(250);
    // open the usage sheet from the footer
    const openBtn = Array.from(document.querySelectorAll('.footer-hint')).find((b) => b.textContent?.includes('使用记录'));
    openBtn?.click();
    await wait(350);
    const card = document.querySelector('.usage-card');
    const stats = Array.from(card?.querySelectorAll('.usage-stats b') ?? []).map((n) => Number(n.textContent));
    const recentRows = card?.querySelectorAll('.usage-list li').length ?? 0;
    const actionRows = card?.querySelectorAll('.usage-actions li').length ?? 0;
    const stored = localStorage.getItem('nmem_view_usage_v1');
    const footerButtons = Array.from(card?.querySelectorAll('footer button') ?? []).map((b) => b.textContent?.trim());
    // clear and confirm it empties
    // the footer now offers granular clears; use "全部清空"
    Array.from(card?.querySelectorAll('button') ?? [])
      .find((b) => b.textContent?.includes('全部清空'))
      ?.click();
    await wait(300);
    const afterClear = document.querySelectorAll('.usage-list li').length;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { paletteHints, stats, recentRows, actionRows, hasStore: !!stored, afterClear, footerButtons };
  });
  const resume = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const pane = document.querySelector('.main-pane');
    const cards = Array.from(document.querySelectorAll('.memory-card'));
    // Find an article tall enough for a meaningful scroll assertion; recent
    // memories can be short and the selected card is not a stable fixture.
    let origin;
    for (const card of cards.slice(0, 12)) {
      card.click();
      await wait(350);
      if (pane.scrollHeight - pane.clientHeight > 700) {
        origin = card;
        break;
      }
    }
    pane.scrollTo({ top: 900 });
    await wait(400);
    const saved = Math.round(pane.scrollTop);
    const other = cards.find((c) => c !== origin);
    other?.click();
    await wait(800);
    const elsewhere = Math.round(pane.scrollTop);
    origin?.click();
    await wait(1000);
    return { saved, elsewhere, restored: Math.round(pane.scrollTop) };
  });
  check(
    'reading position is remembered per memory',
    resume.saved > 600 && resume.elsewhere < 60 && Math.abs(resume.restored - resume.saved) < 60,
    `saved ${resume.saved}, other ${resume.elsewhere}, restored ${resume.restored}`,
  );

  check(
    'usage record offers export and granular clears',
    ['导出 JSON', '清空动作', '清空最近访问', '全部清空'].every((label) =>
      (usage.footerButtons ?? []).some((text) => text?.includes(label)),
    ),
    `${(usage.footerButtons ?? []).join(' / ')}`,
  );
  check(
    'usage record captures visits and actions',
    usage.recentRows >= 2 && usage.actionRows >= 1 && usage.stats[0] >= 2 && usage.hasStore,
    `recent ${usage.recentRows}, actions ${usage.actionRows}, stats ${usage.stats.join('/')}`,
  );
  check('usage record can be cleared', usage.afterClear === 0);
  check(
    'command palette surfaces recent visits when the query is empty',
    usage.paletteHints.some((hint) => /刚刚打开|分钟前打开|小时前打开|天前打开|最近/.test(hint ?? '')),
    `hints ${usage.paletteHints.slice(0, 4).join(',')}`,
  );

  // --- phone -------------------------------------------------------------
  const phone = await browser.newPage();
  await phone.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await phone.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 800));
  await openPhoneReader(phone);

  const mobile = await phone.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: Math.max(
      document.documentElement.scrollWidth,
      document.body.scrollWidth,
    ),
    backVisible: (() => {
      const el = document.querySelector('.mobile-back');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && getComputedStyle(el).display !== 'none';
    })(),
    sheetLeft: Math.round(document.querySelector('.main-pane')?.getBoundingClientRect().left ?? -1),
  }));

  check(
    'phone viewport has no horizontal overflow',
    mobile.scrollWidth <= mobile.innerWidth + 1,
    `inner ${mobile.innerWidth}px vs scroll ${mobile.scrollWidth}px`,
  );
  check('phone reader exposes a back-to-list control', mobile.backVisible);
  check('phone reader sheet is on-screen', mobile.sheetLeft === 0, `left ${mobile.sheetLeft}px`);

  // --- phone: real touch gestures (pull to refresh, long press copy) -------
  const gesturePage = await browser.newPage();
  const gestureRequests = [];
  gesturePage.on('request', (request) => {
    if (/\/api\/memories\?/.test(request.url())) gestureRequests.push(request.url());
  });
  await gesturePage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await gesturePage.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await gesturePage.evaluate(() => {
    // synthetic touches: `hasTouch` viewports accept TouchEvent dispatch, and
    // React's delegated listeners receive them like real input
    window.__fireTouch = (el, type, x, y) => {
      const touch = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
      const active = type === 'touchend' ? [] : [touch];
      el.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          touches: active,
          targetTouches: active,
          changedTouches: [touch],
        }),
      );
    };
    // close the sheet so the list is reachable
    document.querySelector('.mobile-back')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 500));

  const beforePull = gestureRequests.length;
  const pullIndicator = await gesturePage.evaluate(async () => {
    const list = document.querySelector('.memory-list');
    list.scrollTop = 0;
    const rect = list.getBoundingClientRect();
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + 60);
    window.__fireTouch(list, 'touchstart', x, y);
    for (const dy of [40, 80, 120]) {
      window.__fireTouch(list, 'touchmove', x, y + dy);
      await new Promise((res) => setTimeout(res, 40));
    }
    const indicator = document.querySelector('.pull-indicator');
    return indicator ? indicator.textContent?.trim() : null;
  });
  await gesturePage.evaluate(() => {
    const list = document.querySelector('.memory-list');
    window.__fireTouch(list, 'touchend', 0, 0);
  });
  await new Promise((r) => setTimeout(r, 1000));
  const afterPull = gestureRequests.length;
  const pullState = await gesturePage.evaluate(() => ({
    gone: !document.querySelector('.pull-indicator'),
    cards: document.querySelectorAll('.memory-card').length,
  }));
  check(
    'phone pull-to-refresh shows the indicator and refetches',
    pullIndicator?.includes('松开') === true && afterPull > beforePull && pullState.gone,
    `indicator "${pullIndicator}", requests +${afterPull - beforePull}, cards ${pullState.cards}`,
  );

  const longPress = await gesturePage.evaluate(async () => {
    const card = document.querySelector('.memory-card');
    if (!card) return null;
    const id = card.getAttribute('data-id');
    const rect = card.getBoundingClientRect();
    window.__fireTouch(card, 'touchstart', Math.round(rect.x + rect.width / 2), Math.round(rect.y + 30));
    await new Promise((res) => setTimeout(res, 700));
    window.__fireTouch(card, 'touchend', 0, 0);
    await new Promise((res) => setTimeout(res, 400));
    const chip = document.querySelector('.copied-pill');
    return { id, chip: chip?.textContent?.trim() ?? null };
  });
  check(
    'phone long-press copies the public id',
    !!longPress && /已复制/.test(longPress.chip ?? ''),
    longPress ? `${longPress.chip}` : 'no card',
  );
  await gesturePage.close();

  // --- phone: list header controls sit together (macOS window-controls style)
  const header = await phone.evaluate(() => {
    const group = document.querySelector('.list-header-actions');
    const headerEl = document.querySelector('.memory-list-header');
    if (!group || !headerEl) return null;
    const buttons = Array.from(group.querySelectorAll('button')).map((b) => {
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    });
    const g = group.getBoundingClientRect();
    const h = headerEl.getBoundingClientRect();
    return {
      buttons,
      gap: buttons.length === 2 ? Math.round(buttons[1].x - (buttons[0].x + buttons[0].w)) : -1,
      rightGap: Math.round(h.right - g.right),
      sameRow: buttons.length === 2 ? Math.abs(buttons[0].y - buttons[1].y) <= 1 : false,
      touch: buttons.every((b) => b.w >= 32 && b.h >= 32),
    };
  });
  check(
    'phone list controls are grouped and adjacent',
    header && header.gap >= 0 && header.gap <= 12 && header.sameRow && header.rightGap <= 14,
    header ? `gap ${header.gap}px, right gap ${header.rightGap}px, same row ${header.sameRow}` : 'group missing',
  );
  check('phone list controls have 32px+ touch targets', header ? header.touch : false);

  // --- phone: the reader sheet animates exactly once (no double bounce).
  // Motion must be measured without `prefers-reduced-motion`, otherwise the app
  // legitimately jumps instead of animating.
  const motion = await browser.newPage();
  await motion.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await motion.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 700));
  await openPhoneReader(motion);

  const sheetRun = await motion.evaluate(async () => {
    const pane = document.querySelector('.main-pane');
    const tx = () => {
      const m = new DOMMatrixReadOnly(getComputedStyle(pane).transform);
      return Math.round(m.m41);
    };
    const seenAnims = new Set();
    const sample = async (ms, step = 30) => {
      const out = [];
      for (let t = 0; t < ms; t += step) {
        out.push(tx());
        for (const a of document.getAnimations()) {
          seenAnims.add(a.animationName || a.constructor.name);
        }
        await new Promise((r) => setTimeout(r, step));
      }
      return out;
    };
    // close first (sheet is open at this point), then open again
    const closeSamples = [];
    document.querySelector('.mobile-back')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    closeSamples.push(...(await sample(450)));
    const openSamples = [];
    document.querySelector('.memory-card')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    openSamples.push(...(await sample(450)));
    const anims = [...seenAnims];
    return {
      closeSamples,
      openSamples,
      observedAnims: anims,
      viewTransitionAnims: anims.filter((n) => n.startsWith('-ua-view-transition')).length,
    };
  });
  const monotonic = (values, direction) => {
    const clean = values.filter((v, i) => i === 0 || v !== values[i - 1]);
    for (let i = 1; i < clean.length; i++) {
      if (direction === 'up' && clean[i] < clean[i - 1] - 2) return false;
      if (direction === 'down' && clean[i] > clean[i - 1] + 2) return false;
    }
    return true;
  };
  const hasIntermediate = (values) => {
    const uniq = [...new Set(values)];
    return uniq.filter((v) => Math.abs(v) > 4 && Math.abs(v) < 394).length >= 2;
  };
  check(
    'phone sheet closes in one monotonic motion',
    sheetRun.closeSamples.length > 2 &&
      monotonic(sheetRun.closeSamples, 'up') &&
      hasIntermediate(sheetRun.closeSamples) &&
      Math.abs(sheetRun.closeSamples.at(-1)) > 100,
    `${sheetRun.closeSamples.join(',')}`,
  );
  check(
    'phone sheet opens in one monotonic motion',
    sheetRun.openSamples.length > 2 &&
      monotonic(sheetRun.openSamples, 'down') &&
      hasIntermediate(sheetRun.openSamples) &&
      Math.abs(sheetRun.openSamples.at(-1)) < 40,
    `${sheetRun.openSamples.join(',')}`,
  );
  check(
    'phone switch does not stack a view transition on the sheet',
    sheetRun.viewTransitionAnims === 0,
    `${sheetRun.viewTransitionAnims} view-transition animations (seen: ${sheetRun.observedAnims.join(',') || 'none'})`,
  );
  await motion.close();

  // Synthetic owner reply isolates presentation from the availability of the
  // real owner; the production-backed check is performed separately.
  const livePage = await browser.newPage();
  await livePage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await livePage.evaluateOnNewDocument(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/live-relations')) {
        return Promise.resolve(new Response(JSON.stringify({ source: 'owner', relations: [
          { direction: 'out', relation_type: 'depends_on', target_id: 'test-owner-target', target_title: 'Owner relation fixture' },
        ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return original(input, init);
    };
  });
  await livePage.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await openPhoneReader(livePage);
  await livePage.waitForSelector('.live-relations button', { timeout: 10000 });
  const pending = await livePage.evaluate(() => ({
    buttons: document.querySelectorAll('.live-relations button').length,
    pending: document.querySelectorAll('.live-relations .live-pending').length,
  }));
  check(
    'live links the replica has not received are marked 未同步',
    pending.pending === pending.buttons,
    `${pending.pending}/${pending.buttons} marked (fixture target does not exist locally)`,
  );
  const live = await livePage.evaluate(() => {
    const button = document.querySelector('.live-relations button');
    button.scrollIntoView({ block: 'center' });
    const rect = button.getBoundingClientRect();
    return { text: button.textContent, width: rect.width, height: rect.height, overflow: document.documentElement.scrollWidth > innerWidth };
  });
  check('phone displays owner relationship with a usable target',
    live.text.includes('depends_on') && live.text.includes('Owner relation fixture') && live.width >= 32 && live.height >= 32 && !live.overflow,
    `${live.width}×${live.height}px, overflow ${live.overflow}`);
  await livePage.close();
} finally {
  await browser.close();
}

if (fail.length > 0) {
  console.error(`\n${fail.length} UI check(s) failed`);
  process.exit(1);
}
console.log('\nall UI checks passed');
// Chrome can outlive `browser.close()` for a moment; a leftover child with piped
// stdio keeps this process alive until `timeout` kills it (exit 124), which turns
// a green run red for no reason. Exit as soon as the verdict is printed.
process.exit(0);
