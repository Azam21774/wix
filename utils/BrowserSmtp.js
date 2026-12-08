'use strict';
/**
 * BrowserSmtp - everything that touches Chrome itself.
 *  - launches a real Chrome with a remote-debugging port + its own profile
 *  - connects / disconnects puppeteer to an already-open Chrome (CDP)
 *  - maximizes the window (Browser.getWindowForTarget / Browser.setWindowBounds)
 *  - page title + "is the Wix dashboard ready?" checks
 */
const fs = require('fs');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');
const { typeText } = require('./typing');

const LOGIN_URL = 'https://users.wix.com/signin';
const SALES_SELECTOR = 'a[data-hook="giza-sidebar-item-sub-menu-cluster-sales/sidebar-item"]';

const SKIP_TARGETS = new Set(['service_worker', 'shared_worker', 'background_page', 'worker']);

const DISABLED_FEATURES = [
  'Translate', 'MediaRouter', 'OptimizationGuideModelDownloading', 'CalculateNativeWinOcclusion',
  'IsolateOrigins', 'site-per-process', 'BackForwardCache', 'AutofillServerCommunication',
  'InterestFeedContentSuggestions', 'PrivacySandboxSettings4',
];

/**
 * Requests that are blocked inside Chrome itself while orders run (no round trip through
 * the app, so blocking costs nothing). Only analytics/telemetry and video/audio: none of them
 * are needed to create an order, but they keep the CPU and network busy in every window.
 */
const BLOCK_ALWAYS = [
  '*google-analytics.com*', '*googletagmanager.com*', '*doubleclick.net*', '*googleadservices.com*',
  '*connect.facebook.net*', '*hotjar.com*', '*fullstory.com*', '*clarity.ms*', '*nr-data.net*',
  '*sentry.io*', '*sentry-cdn.com*', '*frog.wix.com*',
  '*.mp4', '*.mp4?*', '*.webm', '*.webm?*', '*.m3u8*', '*.mp3', '*.mp3?*',
];
const BLOCK_IMAGES = [
  '*.png', '*.png?*', '*.jpg', '*.jpg?*', '*.jpeg', '*.jpeg?*', '*.gif', '*.gif?*', '*.webp', '*.webp?*', '*.avif', '*.avif?*',
  '*static.wixstatic.com/media/*',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Rejects instead of waiting forever, so a stuck Chrome call can never freeze an account. */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function findChrome(custom) {
  const c = [];
  if (custom) c.push(custom);
  if (process.platform === 'darwin') {
    c.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else if (process.platform === 'win32') {
    for (const base of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (base) c.push(`${base}\\Google\\Chrome\\Application\\chrome.exe`);
    }
  } else {
    c.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium');
  }
  return c.find((p) => p && fs.existsSync(p)) || null;
}

class BrowserSmtp {
  constructor({ getChromePath = () => '' } = {}) {
    this.getChromePath = getChromePath;
    this.pids = new Map(); // port -> pid of the Chrome we started
  }

  // ---------- Chrome process ----------
  async isAlive(port, timeout = 1500) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeout) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Open windows (tabs) of a running Chrome, no puppeteer connection needed. null = Chrome not running. */
  async listTargets(port) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return null;
      const list = await res.json();
      return list.filter((t) => t.type === 'page' && !String(t.url).startsWith('devtools://')).map((t) => ({ title: t.title, url: t.url }));
    } catch {
      return null;
    }
  }

  /** Starts Chrome (if the port isn't already serving one). Returns true when it launched a new one. */
  async launch({ port, profileDir, windowIndex = 0, url = LOGIN_URL }) {
    if (await this.isAlive(port)) return false;
    const exe = findChrome(this.getChromePath());
    if (!exe) {
      throw new Error('Chrome not found. Set its location under "Chrome location" in the app.');
    }
    fs.mkdirSync(profileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      // keep windows that are hidden behind others running at full speed (no throttled timers)
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      // switch off everything an automation window does not need, so several windows stay light
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-domain-reliability',
      '--disable-client-side-phishing-detection',
      '--disable-breakpad',
      '--disable-hang-monitor',
      '--disable-notifications',
      '--disable-print-preview',
      '--disable-search-engine-choice-screen',
      '--metrics-recording-only',
      '--no-service-autorun',
      '--no-pings',
      '--mute-audio',
      // fewer animations and no smooth scrolling = much less repainting in every window
      '--force-prefers-reduced-motion',
      '--disable-smooth-scrolling',
      // CDP messages are never rate limited (puppeteer drives the tabs through them)
      '--disable-ipc-flooding-protection',
      // RAM/CPU: the Wix dashboard embeds many iframes from other domains; with site isolation
      // each of them is a separate renderer process (and a separate puppeteer session).
      // Keeping them in the tab's own process roughly halves the processes and memory per window.
      // BackForwardCache would keep old pages alive in memory; this window never goes "back".
      `--disable-features=${DISABLED_FEATURES.join(',')}`,
      `--window-position=${40 * windowIndex},${30 * windowIndex}`,
      url,
    ];
    await new Promise((resolve, reject) => {
      const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => { this.pids.set(port, child.pid); child.unref(); resolve(); });
    });
    for (let i = 0; i < 100; i++) {
      if (await this.isAlive(port, 800)) return true;
      await sleep(250);
    }
    throw new Error(`Chrome did not open on port ${port}.`);
  }

  /** Closes the Chrome on this port: politely over CDP first, then by killing the process we started. */
  async closeChrome(port) {
    if (await this.isAlive(port, 800)) {
      try {
        const browser = await this.connect(port);
        await browser.close();
      } catch { /* fall through to the checks below */ }
    }
    for (let i = 0; i < 16 && (await this.isAlive(port, 400)); i++) await sleep(250);
    const pid = this.pids.get(port);
    if (pid && (await this.isAlive(port, 400))) {
      try { process.kill(pid); } catch { /* already gone */ }
    }
    this.pids.delete(port);
  }

  // ---------- puppeteer session ----------
  /** Connects to the Chrome on this port. Never hangs: 2 tries of 20s each. */
  async connect(port) {
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const pending = puppeteer.connect({
        browserURL: `http://127.0.0.1:${port}`,
        defaultViewport: null,
        protocolTimeout: 60000,
        // Do not attach to service workers / shared workers: puppeteer would open a debugging
        // session for each one and stream all their events into the app for nothing.
        targetFilter: (t) => !SKIP_TARGETS.has(t.type()),
      });
      try {
        return await withTimeout(pending, 20000, 'connecting to Chrome');
      } catch (err) {
        lastError = err;
        pending.then((b) => b.disconnect()).catch(() => {}); // drop a late connection
        await sleep(800);
      }
    }
    throw new Error(`${lastError.message} Close any dialog inside that Chrome window and try again.`);
  }

  async disconnect(browser) {
    try { await withTimeout(Promise.resolve(browser.disconnect()), 4000, 'Disconnecting'); } catch { /* already gone */ }
  }

  /** Page targets of a connected Chrome (no tab is attached yet, so this can never hang). */
  _pageTargets(browser) {
    return browser.targets().filter((t) => t.type() === 'page' && !t.url().startsWith('devtools://'));
  }

  tabUrls(browser) {
    return this._pageTargets(browser).map((t) => t.url() || '(blank)');
  }

  async getMainPage(browser) {
    for (const t of this._pageTargets(browser)) {
      try {
        const page = await withTimeout(t.page(), 8000, 'Attaching to the Chrome tab');
        if (page) return page;
      } catch { /* try the next tab */ }
    }
    return withTimeout(browser.newPage(), 10000, 'Opening a Chrome tab');
  }

  async maximize(page) {
    try {
      const session = page.createCDPSession ? await page.createCDPSession() : await page.target().createCDPSession();
      const { windowId } = await session.send('Browser.getWindowForTarget');
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
      await session.detach().catch(() => {});
    } catch { /* cosmetic only */ }
  }

  // ---------- page checks ----------
  async pageInfo(page) {
    return { title: await page.title().catch(() => ''), url: page.url() };
  }

  /** True when this page is a Wix site dashboard (the sidebar "Sales" item exists). */
  async isDashboardReady(page) {
    try {
      if (!/manage\.wix\.com/.test(page.url())) return false;
      return !!(await withTimeout(page.$(SALES_SELECTOR), 6000, 'checking the dashboard tab'));
    } catch {
      return false;
    }
  }

  /** The tab that shows a Wix site dashboard, or null. Only Wix tabs are inspected, each with a time limit. */
  async findDashboardPage(browser) {
    const pages = await withTimeout(browser.pages(), 15000, 'listing the Chrome tabs');
    for (const p of pages.filter((x) => /manage\.wix\.com/.test(x.url()))) {
      if (await this.isDashboardReady(p)) return p;
    }
    return null;
  }

  /**
   * Makes the tab behave as if its window were in front and focused, even when other Chrome
   * windows are stacked on top of it. Without this a covered window can stall (paused rendering,
   * missing focus events), which is what made several windows lag. The CDP session is kept
   * attached on purpose: the emulation lasts only as long as the session does.
   */
  async keepActive(page) {
    try {
      const session = page.createCDPSession ? await page.createCDPSession() : await page.target().createCDPSession();
      await withTimeout(session.send('Emulation.setFocusEmulationEnabled', { enabled: true }), 5000, 'Enabling background mode');
      await session.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
      return true;
    } catch {
      return false; // not essential: the window then simply behaves as before
    }
  }

  /**
   * Blocks analytics and video (and images, if chosen in Settings) inside this tab.
   * Uses the tab's existing puppeteer session, which already has the Network domain on,
   * so no extra event stream is opened. Only used while orders run, never on the login page
   * (the login captcha needs its images).
   */
  async lighten(page, { blockImages = false } = {}) {
    const urls = blockImages ? [...BLOCK_ALWAYS, ...BLOCK_IMAGES] : BLOCK_ALWAYS;
    try {
      let client = typeof page._client === 'function' ? page._client() : null;
      if (!client) {
        client = page.createCDPSession ? await page.createCDPSession() : await page.target().createCDPSession();
        await client.send('Network.enable');
      }
      await withTimeout(client.send('Network.setBlockedURLs', { urls }), 5000, 'Blocking extras');
      return true;
    } catch {
      return false; // not essential
    }
  }

  // ---------- Wix sign-in (fills only, never submits the final login) ----------
  async fillLogin(page, email, password, typingDelay = 30) {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const EMAIL = 'input[name="email"]';
    const deadline = Date.now() + 30000;
    let formShown = false;
    while (Date.now() < deadline && !formShown) {
      formShown = await page.waitForSelector(EMAIL, { visible: true, timeout: 500 }).then(() => true).catch(() => false);
      if (!formShown && (await this.isDashboardReady(page))) return 'already-logged-in';
    }
    if (!formShown) throw new Error('Wix sign-in form did not appear.');

    await page.click(EMAIL, { clickCount: 3 });
    await typeText(page, EMAIL, email, typingDelay);

    const SUBMIT = 'button[data-hook="emailStep.submitButton"]:not([disabled])';
    await page.waitForSelector(SUBMIT, { visible: true, timeout: 20000, polling: 100 });
    await page.click(SUBMIT);

    const PASS = 'input[type="password"]';
    await page.waitForSelector(PASS, { visible: true, timeout: 30000, polling: 100 });
    await page.click(PASS, { clickCount: 3 });
    await typeText(page, PASS, password, typingDelay);
    return 'filled';
  }
}

module.exports = { BrowserSmtp, LOGIN_URL, SALES_SELECTOR, findChrome, withTimeout };
