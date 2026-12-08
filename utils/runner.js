'use strict';
/**
 * Runner - every account has its own recipients and its own Chrome window.
 *   openAndFill(id) / openAndFillAll()   open Chrome and fill the Wix login (you finish the login)
 *   start()                              process pending recipients (also used to resume)
 *   stop()                               finish the order in progress, then stop
 *   restart()                            mark every recipient as pending again
 *   shutdown()                           close every Chrome window this app opened
 * Each recipient is saved as created/failed right after its order, so resume always
 * continues with the next pending recipient of each account.
 */
const EventEmitter = require('events');
const path = require('path');
const crypto = require('crypto');
const { BrowserSmtp, SALES_SELECTOR } = require('./BrowserSmtp');
const { createWixBot } = require('./wixOrders');
const { parseAccountLines, parseRecipientLines, validateItem } = require('./parse');

const BASE_PORT = 9400;
const MAX_FAILS_IN_A_ROW = 3;
const DASHBOARD = 'https://manage.wix.com/dashboard';
const BUSY = ['opening', 'connecting', 'running'];
const PASSIVE = ['idle', 'ready', 'login', 'closed'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function countOf(acc) {
  let created = 0;
  let failed = 0;
  let pending = 0;
  for (const r of acc.recipients) {
    if (r.status === 'created') created++;
    else if (r.status === 'failed') failed++;
    else pending++;
  }
  return { total: acc.recipients.length, created, failed, pending };
}

class Runner extends EventEmitter {
  constructor({ store, profilesDir, bs, botFactory = createWixBot }) {
    super();
    this.store = store;
    this.profilesDir = profilesDir;
    this.bs = bs || new BrowserSmtp({ getChromePath: () => this.store.data.settings.chromePath });
    this.botFactory = botFactory;
    this.state = new Map(); // account id -> { status, message, title, url, alive, current }
    this.revs = new Map(); // account id -> number, bumped whenever its recipients change
    this.workers = new Map(); // account id -> Promise
    this.stopRequested = false;
    this._last = '';
  }

  // ---------- helpers ----------
  get accounts() { return this.store.data.accounts; }

  _acc(id) {
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) throw new Error('Account not found.');
    return acc;
  }

  _st(id) {
    if (!this.state.has(id)) this.state.set(id, { status: 'idle', message: '', title: '', url: '', alive: false, current: null });
    return this.state.get(id);
  }

  _set(id, status, message = '') {
    Object.assign(this._st(id), { status, message });
    this.emitUpdate();
  }

  _touch(acc) {
    this.revs.set(acc.id, (this.revs.get(acc.id) || 0) + 1);
    this.store.save();
    this.emitUpdate();
  }

  _log(acc, msg) {
    const text = String(msg).trim();
    if (text) this.emit('log', { time: Date.now(), email: acc.email, msg: text });
  }

  _port(acc) {
    if (!acc.port) {
      const used = new Set(this.accounts.map((a) => a.port).filter(Boolean));
      let port = BASE_PORT;
      while (used.has(port)) port++;
      acc.port = port;
      this.store.save();
    }
    return acc.port;
  }

  _profileDir(acc) {
    return path.join(this.profilesDir, acc.email.replace(/[^a-z0-9._-]/gi, '_'));
  }

  isBusy(acc) {
    return this.workers.has(acc.id) || BUSY.includes(this._st(acc.id).status);
  }

  // ---------- accounts ----------
  addAccounts(text) {
    const { entries, invalid } = parseAccountLines(text);
    let added = 0;
    let updated = 0;
    for (const e of entries) {
      const existing = this.accounts.find((a) => a.email.toLowerCase() === e.email.toLowerCase());
      if (existing) {
        if (existing.password !== e.password) { existing.password = e.password; updated++; }
        continue;
      }
      this.accounts.push({ id: crypto.randomUUID(), email: e.email, password: e.password, port: null, dashboardUrl: null, recipients: [] });
      added++;
    }
    this.store.save();
    this.emitUpdate(true);
    return { added, updated, duplicates: entries.length - added - updated, invalid };
  }

  removeAccount(id) {
    const acc = this._acc(id);
    if (this.isBusy(acc)) throw new Error('Stop the automation before removing this account.');
    this.store.data.accounts = this.accounts.filter((a) => a.id !== id);
    this.state.delete(id);
    this.revs.delete(id);
    this.store.save();
    if (acc.port) this.bs.closeChrome(acc.port).catch(() => {});
    this.emitUpdate(true);
  }

  // ---------- recipients (private to each account) ----------
  addRecipients(id, text) {
    const acc = this._acc(id);
    const { entries, invalid } = parseRecipientLines(text);
    const have = new Set(acc.recipients.map((r) => r.email.toLowerCase()));
    let added = 0;
    for (const e of entries) {
      const key = e.email.toLowerCase();
      if (have.has(key)) continue;
      have.add(key);
      acc.recipients.push({ id: crypto.randomUUID(), ...e, status: 'pending', error: '' });
      added++;
    }
    this._touch(acc);
    this.emitUpdate(true);
    return { added, duplicates: entries.length - added, invalid };
  }

  listRecipients(id) {
    const acc = this._acc(id);
    return {
      current: this._st(id).current,
      recipients: acc.recipients.map((r) => ({ id: r.id, firstName: r.firstName, lastName: r.lastName, email: r.email, status: r.status, error: r.error || '' })),
    };
  }

  clearRecipients(id, mode) {
    const acc = this._acc(id);
    if (this.isBusy(acc)) throw new Error('Stop the automation before clearing recipients.');
    acc.recipients = mode === 'all' ? [] : acc.recipients.filter((r) => r.status !== 'created');
    this._touch(acc);
    this.emitUpdate(true);
  }

  retryFailed(id) {
    const acc = this._acc(id);
    for (const r of acc.recipients) if (r.status === 'failed') { r.status = 'pending'; r.error = ''; }
    const s = this._st(id);
    if (s.status === 'attention') Object.assign(s, { status: 'idle', message: '' });
    this._touch(acc);
    this.emitUpdate(true);
  }

  // ---------- view model for the UI ----------
  snapshot() {
    let recipients = 0;
    let created = 0;
    let failed = 0;
    let pending = 0;
    let active = 0;

    const accounts = this.accounts.map((a) => {
      const c = countOf(a);
      const s = this._st(a.id);
      let { status, message } = s;
      if (PASSIVE.includes(status) && c.total > 0 && c.pending === 0) {
        status = 'done';
        message = c.failed ? `${c.failed} failed. Use "Retry failed".` : 'All orders created.';
      }
      recipients += c.total; created += c.created; failed += c.failed; pending += c.pending;
      if (status === 'running') active++;
      return {
        id: a.id, email: a.email, port: a.port, status, message,
        total: c.total, created: c.created, failed: c.failed, pending: c.pending,
        alive: s.alive, title: s.title, current: s.current, rev: this.revs.get(a.id) || 0,
      };
    });

    const running = this.workers.size > 0;
    return {
      running,
      stopping: running && this.stopRequested,
      canResume: pending > 0 && (created + failed > 0 || accounts.some((x) => x.status === 'paused')),
      canStart: pending > 0,
      hasProgress: created + failed > 0,
      stats: { accounts: accounts.length, active, recipients, created, failed, pending },
      accounts,
    };
  }

  emitUpdate(force = false) {
    const snap = this.snapshot();
    const json = JSON.stringify(snap);
    if (!force && json === this._last) return;
    this._last = json;
    this.emit('update', snap);
  }

  /** Cheap poll over plain HTTP: which Chrome windows are open and what is in them. */
  async refreshWindows() {
    for (const acc of this.accounts) {
      if (!acc.port) continue;
      const s = this._st(acc.id);
      const targets = await this.bs.listTargets(acc.port);
      s.alive = !!targets;
      s.title = targets && targets[0] ? targets[0].title : '';
      s.url = targets && targets[0] ? targets[0].url : '';
      if (PASSIVE.includes(s.status)) {
        const onDashboard = !!targets && targets.some((t) => /manage\.wix\.com\/dashboard/.test(t.url));
        if (onDashboard) { s.status = 'ready'; s.message = 'Logged in. Ready to start.'; }
        else if (!targets && s.status !== 'idle') { s.status = 'closed'; s.message = 'Chrome window is closed.'; }
        else if (targets && s.status === 'ready') { s.status = 'login'; s.message = 'Waiting for you to log in.'; }
      }
    }
    this.emitUpdate();
  }

  // ---------- open Chrome and fill the login ----------
  async openAndFill(id) {
    const acc = this._acc(id);
    if (this.isBusy(acc)) throw new Error('This account is busy. Stop the automation first.');
    await this._open(acc, this.accounts.indexOf(acc));
    await this.refreshWindows();
  }

  async openAndFillAll() {
    const targets = this.accounts.filter((a) => !this.isBusy(a));
    if (!targets.length) throw new Error('Add an account first.');
    await Promise.allSettled(targets.map(async (acc, i) => {
      await sleep(i * 700); // stagger so the Chrome windows don't all start at once
      await this._open(acc, this.accounts.indexOf(acc));
    }));
    await this.refreshWindows();
  }

  async _open(acc, windowIndex) {
    let browser;
    try {
      this._set(acc.id, 'opening', 'Opening Chrome...');
      const port = this._port(acc);
      await this.bs.launch({ port, profileDir: this._profileDir(acc), windowIndex });
      browser = await this.bs.connect(port);
      const page = await this.bs.getMainPage(browser);
      await this.bs.maximize(page);
      const result = await this.bs.fillLogin(page, acc.email, acc.password);
      if (result === 'already-logged-in') {
        this._set(acc.id, 'ready', 'Already logged in. Ready to start.');
        this._log(acc, 'Already logged in.');
      } else {
        this._set(acc.id, 'login', 'Filled in. Finish logging in inside this Chrome window.');
        this._log(acc, 'Email and password filled. Finish the login in Chrome.');
      }
    } catch (err) {
      this._set(acc.id, 'error', err.message);
      this._log(acc, `Could not open Chrome: ${err.message}`);
    } finally {
      if (browser) await this.bs.disconnect(browser);
    }
  }

  // ---------- start / resume ----------
  start() {
    const itemError = validateItem(this.store.data.item);
    if (itemError) throw new Error(itemError);
    if (!this.accounts.length) throw new Error('Add an account first.');
    if (this.stopRequested && this.workers.size) throw new Error('Stopping. Wait for the current orders to finish, then start again.');

    const targets = this.accounts.filter((a) => !this.isBusy(a) && countOf(a).pending > 0);
    if (!targets.length) throw new Error('There are no pending recipients to process.');

    if (!this.workers.size) this.stopRequested = false;
    targets.forEach((acc) => {
      const p = this._runAccount(acc)
        .catch(() => {})
        .finally(() => {
          this.workers.delete(acc.id);
          if (!this.workers.size) this.stopRequested = false;
          this.emitUpdate(true);
        });
      this.workers.set(acc.id, p);
    });
    this.emitUpdate(true);
    return { started: targets.length };
  }

  async whenIdle() {
    while (this.workers.size) await Promise.allSettled([...this.workers.values()]);
  }

  async _runAccount(acc) {
    const s = this._st(acc.id);
    const item = this.store.data.item;
    const idx = this.accounts.indexOf(acc);
    let browser;
    let closeAfter = false;

    try {
      this._set(acc.id, 'connecting', 'Connecting to Chrome...');
      const port = this._port(acc);
      let reopened = false;
      if (!(await this.bs.isAlive(port))) {
        this._log(acc, 'Chrome was closed. Reopening it with the saved profile...');
        await this.bs.launch({ port, profileDir: this._profileDir(acc), windowIndex: idx, url: acc.dashboardUrl || DASHBOARD });
        reopened = true;
      }
      browser = await this.bs.connect(port);
      if (reopened) {
        const first = await this.bs.getMainPage(browser);
        await this.bs.maximize(first);
        await first.waitForSelector(SALES_SELECTOR, { visible: true, timeout: 25000 }).catch(() => {});
      }

      const page = await this.bs.findDashboardPage(browser);
      if (!page) {
        this._set(acc.id, 'login', 'Not logged in. Click "Open and fill", log in, then start again.');
        return;
      }
      page.on('dialog', (d) => d.accept().catch(() => {}));

      const siteId = (/dashboard\/([0-9a-f-]{36})/i.exec(page.url()) || [])[1] || null;
      if (siteId) { acc.dashboardUrl = `${DASHBOARD}/${siteId}`; this.store.save(); }
      await page.bringToFront().catch(() => {});

      const bot = this.botFactory({ log: (m) => this._log(acc, m), getSiteId: () => siteId });
      let first = true; // the first order of every session clicks Sales first
      let failsInARow = 0;

      for (;;) {
        if (this.stopRequested) break;
        const r = acc.recipients.find((x) => x.status === 'pending');
        if (!r) break;

        const c = countOf(acc);
        s.current = r.id;
        this._set(acc.id, 'running', `Creating order ${c.created + c.failed + 1} of ${c.total}: ${r.firstName} ${r.lastName}`);
        try {
          await bot.createOrderForCustomer(page, {
            itemName: item.name, itemPrice: item.price, itemInfo: item.info, customer: r, isFirst: first,
          });
          r.status = 'created';
          r.error = '';
          first = false;
          failsInARow = 0;
        } catch (err) {
          r.status = 'failed';
          r.error = err.message;
          first = true;
          failsInARow++;
          this._log(acc, `Failed for ${r.firstName} ${r.lastName}: ${err.message}`);
        }
        s.current = null;
        this._touch(acc);
        if (failsInARow >= MAX_FAILS_IN_A_ROW) {
          this._set(acc.id, 'attention', `${MAX_FAILS_IN_A_ROW} orders failed in a row. Check the Chrome window, then start again.`);
          return;
        }
      }

      const c = countOf(acc);
      if (c.pending === 0) {
        this._set(acc.id, 'idle', '');
        closeAfter = this.store.data.settings.closeWhenDone && c.failed === 0;
        this._log(acc, c.failed ? `Finished with ${c.failed} failed. Chrome stays open so you can check.` : 'All orders created.');
      } else {
        this._set(acc.id, 'paused', 'Stopped. Resume continues with the next recipient.');
      }
    } catch (err) {
      this._set(acc.id, 'error', err.message);
      this._log(acc, `Error: ${err.message}`);
    } finally {
      s.current = null;
      if (browser) await this.bs.disconnect(browser);
      if (closeAfter && acc.port) {
        await this.bs.closeChrome(acc.port).catch(() => {});
        this._log(acc, 'Chrome closed.');
      }
    }
  }

  // ---------- stop / restart / shutdown ----------
  stop() {
    if (!this.workers.size) return;
    this.stopRequested = true;
    for (const acc of this.accounts) {
      const s = this._st(acc.id);
      if (s.status === 'running') s.message = 'Finishing the current order, then stopping...';
    }
    this.emitUpdate(true);
  }

  restart() {
    if (this.workers.size) throw new Error('Stop the automation first.');
    for (const acc of this.accounts) {
      for (const r of acc.recipients) { r.status = 'pending'; r.error = ''; }
      const s = this._st(acc.id);
      if (['done', 'paused', 'attention', 'error'].includes(s.status)) Object.assign(s, { status: 'idle', message: '' });
      this.revs.set(acc.id, (this.revs.get(acc.id) || 0) + 1);
    }
    this.store.save();
    this.emitUpdate(true);
  }

  /** Closes every Chrome window this app opened. */
  async shutdown() {
    await Promise.allSettled(this.accounts.filter((a) => a.port).map((a) => this.bs.closeChrome(a.port)));
  }
}

module.exports = { Runner };
