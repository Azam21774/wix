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

const LOGIN_URL = 'https://users.wix.com/signin';
const SALES_SELECTOR = 'a[data-hook="giza-sidebar-item-sub-menu-cluster-sales/sidebar-item"]';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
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
  connect(port) {
    return puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
  }

  async disconnect(browser) {
    try { await browser.disconnect(); } catch { /* already gone */ }
  }

  async getMainPage(browser) {
    const pages = await browser.pages();
    const real = pages.filter((p) => !p.url().startsWith('devtools://'));
    return real[0] || browser.newPage();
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
      return /manage\.wix\.com/.test(page.url()) && !!(await page.$(SALES_SELECTOR));
    } catch {
      return false;
    }
  }

  async findDashboardPage(browser) {
    for (const p of await browser.pages()) {
      if (await this.isDashboardReady(p)) return p;
    }
    return null;
  }

  // ---------- Wix sign-in (fills only, never submits the final login) ----------
  async fillLogin(page, email, password) {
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
    await page.type(EMAIL, email, { delay: 50 });

    const SUBMIT = 'button[data-hook="emailStep.submitButton"]:not([disabled])';
    await page.waitForSelector(SUBMIT, { visible: true, timeout: 20000, polling: 100 });
    await page.click(SUBMIT);

    const PASS = 'input[type="password"]';
    await page.waitForSelector(PASS, { visible: true, timeout: 30000, polling: 100 });
    await page.click(PASS, { clickCount: 3 });
    await page.type(PASS, password, { delay: 50 });
    return 'filled';
  }
}

module.exports = { BrowserSmtp, LOGIN_URL, SALES_SELECTOR, findChrome };
