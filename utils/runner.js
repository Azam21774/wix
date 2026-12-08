'use strict';
/**
 * Runner - several accounts (one Chrome window each) work through ONE shared recipient list.
 *   openAndFill(id) / openAndFillAll()   open Chrome and fill the Wix login (you finish the login)
 *   start()                              process pending recipients (also used to resume)
 *   stop()                               every window finishes the order in progress, then stops
 *   restart()                            mark every recipient as pending again
 *   shutdown()                           close every Chrome window this app opened
 *
 * Distribution: the first round is round-robin (recipient 1 -> Chrome 1, 2 -> Chrome 2, ...).
 * After that every window independently takes the next unprocessed recipient the moment it is
 * free, so no window ever waits for another one. See utils/recipientQueue.js.
 */
const EventEmitter = require('events');
const path = require('path');
const crypto = require('crypto');
const { BrowserSmtp, SALES_SELECTOR } = require('./BrowserSmtp');
const { createWixBot } = require('./wixOrders');
const { RecipientQueue } = require('./recipientQueue');
const { parseAccountLines, parseRecipientLines, validateItem } = require('./parse');
const { normalizeDelay } = require('./typing');

const BASE_PORT = 9400;
const MAX_FAILS_IN_A_ROW = 3;
const DASHBOARD = 'https://manage.wix.com/dashboard';
const PASSIVE = ['idle', 'ready', 'login', 'closed'];
const LOGGED_IN = ['ready', 'queued', 'connecting', 'running', 'paused'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Runner extends EventEmitter {
  /**
   * @param staggerMs  delay between starting each Chrome window, so they do not all load the
   *                   heavy Wix dashboard at the same instant (the main cause of start-up freezes)
   * @param updateMs   UI updates are merged and sent at most this often (0 = immediately)
   */
  constructor({ store, profilesDir, bs, botFactory = createWixBot, staggerMs = 1500, updateMs = 250 }) {
    super();
    this.store = store;
    this.profilesDir = profilesDir;
    this.bs = bs || new BrowserSmtp({ getChromePath: () => this.store.data.settings.chromePath });
    this.botFactory = botFactory;
    this.staggerMs = staggerMs;
    this.updateMs = updateMs;
    this.rq = new RecipientQueue(store, { onChange: () => { this.rev++; this.emitUpdate(); } });
    this.rev = 0; // bumped whenever the recipient list changes, so the UI reloads it only then
    this.state = new Map(); // account id -> { status, message, title, url, alive, current, currentName }
    this.workers = new Map(); // account id -> Promise
    this.opening = new Set(); // account ids whose Chrome is being opened right now
    this.queue = []; // accounts waiting for a free slot (Settings > Accounts at once)
    this.stopRequested = false;
    this._last = '';
    this._timer = null;
    this._refreshing = false;
  }

  // ---------- helpers ----------
  get accounts() { return this.store.data.accounts; }
  get recipients() { return this.store.data.recipients; }

  _acc(id) {
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) throw new Error('Account not found.');
    return acc;
  }

  _st(id) {
    if (!this.state.has(id)) this.state.set(id, { status: 'idle', message: '', title: '', url: '', alive: false, current: null, currentName: '' });
    return this.state.get(id);
  }

  _set(id, status, message = '') {
    Object.assign(this._st(id), { status, message });
    this.emitUpdate();
  }

  _changed() {
    this.rev++;
    this.store.save();
    this.emitUpdate(true);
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
    return this.workers.has(acc.id) || this.opening.has(acc.id) || this.queue.includes(acc);
  }

  get running() { return this.workers.size > 0 || this.queue.length > 0; }

  _typingDelay() { return normalizeDelay(this.store.data.settings.typingDelay); }

  /** How many accounts may run at the same time. 0 or empty = all of them. */
  _limit() {
    const n = Math.floor(Number(this.store.data.settings.parallel));
    return n >= 1 ? n : Infinity;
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
      this.accounts.push({ id: crypto.randomUUID(), email: e.email, password: e.password, port: null, dashboardUrl: null });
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
    this.store.save();
    if (acc.port) this.bs.closeChrome(acc.port).catch(() => {});
    this.emitUpdate(true);
  }

  // ---------- recipients (one list shared by every account) ----------
  addRecipients(text) {
    const { entries, invalid } = parseRecipientLines(text);
    const have = new Set(this.recipients.map((r) => r.email.toLowerCase()));
    let added = 0;
    for (const e of entries) {
      const key = e.email.toLowerCase();
      if (have.has(key)) continue;
      have.add(key);
      this.recipients.push({ id: crypto.randomUUID(), ...e, status: 'pending', error: '', by: null });
      added++;
    }
    this._changed();
    return { added, duplicates: entries.length - added, invalid };
  }

  /** Filtering happens here, so the UI only ever receives the rows it shows. */
  listRecipients({ filter = 'all', query = '', limit = 400 } = {}) {
    const emails = new Map(this.accounts.map((a) => [a.id, a.email]));
    const q = String(query || '').trim().toLowerCase();
    const rows = [];
    let matched = 0;
    for (const r of this.recipients) {
      if (filter !== 'all' && r.status !== filter) continue;
      if (q && !`${r.firstName} ${r.lastName} ${r.email}`.toLowerCase().includes(q)) continue;
      matched++;
      if (rows.length < limit) {
        const lastBy = r.lastOrderBy ? (emails.get(r.lastOrderBy) || 'removed account') : '';
        rows.push({
          id: r.id, firstName: r.firstName, lastName: r.lastName, email: r.email, status: r.status, error: r.error || '',
          by: r.by ? (emails.get(r.by) || 'removed account') : '',
          orders: r.orders || 0, lastOrderAt: r.lastOrderAt || null, lastOrderBy: lastBy,
        });
      }
    }
    return { rev: this.rev, matched, total: this.recipients.length, rows };
  }

  clearRecipients(mode) {
    if (this.running) throw new Error('Stop the automation before clearing recipients.');
    this.rq.releaseAll();
    this.store.data.recipients = mode === 'all' ? [] : this.recipients.filter((r) => r.status !== 'created');
    this._changed();
  }

  /**
   * "Remove from Created": the recipient leaves the Created section and becomes Pending again,
   * so the next Start / Resume (or a window that is running right now) creates a new order for it.
   * Nothing is deleted: the recipient stays in All Recipients with its data and order history,
   * and the order already made in Wix is not touched.
   * @param ids  recipient ids, or 'all' for every created recipient
   */
  uncreate(ids) {
    const want = ids === 'all' ? null : new Set([].concat(ids));
    let changed = 0;
    for (const r of this.recipients) {
      if (r.status !== 'created' || (want && !want.has(r.id))) continue; // never touches one being created right now
      r.status = 'pending';
      r.error = '';
      r.by = null;
      changed++;
    }
    if (changed) {
      for (const acc of this.accounts) {
        const s = this._st(acc.id);
        if (s.status === 'done') Object.assign(s, { status: 'idle', message: '' });
      }
      this._changed(); // saved to disk at once
    }
    return { changed };
  }

  /** Puts failed recipients back in the shared queue. Works while running: free windows pick them up. */
  retryFailed() {
    for (const r of this.recipients) if (r.status === 'failed') { r.status = 'pending'; r.error = ''; r.by = null; }
    for (const acc of this.accounts) {
      const s = this._st(acc.id);
      if (s.status === 'attention') Object.assign(s, { status: 'idle', message: '' });
    }
    this._changed();
  }

  // ---------- view model for the UI ----------
  snapshot() {
    const c = this.rq.counts();
    const per = new Map(this.accounts.map((a) => [a.id, { created: 0, failed: 0 }]));
    for (const r of this.recipients) {
      const p = r.by && per.get(r.by);
      if (p && (r.status === 'created' || r.status === 'failed')) p[r.status]++;
    }
    const allDone = c.total > 0 && c.pending === 0 && c.working === 0;

    const accounts = this.accounts.map((a) => {
      const s = this._st(a.id);
      const p = per.get(a.id);
      let { status, message } = s;
      if (PASSIVE.includes(status) && allDone) {
        status = 'done';
        message = p.failed ? `${p.failed} failed. Use "Retry failed".` : 'Shared list finished.';
      }
      return {
        id: a.id, email: a.email, port: a.port, status, message,
        created: p.created, failed: p.failed,
        alive: s.alive, title: s.title, current: s.current, currentName: s.currentName,
      };
    });

    const running = this.running;
    return {
      running,
      stopping: running && this.stopRequested,
      canResume: c.pending > 0 && (c.created + c.failed > 0 || accounts.some((x) => x.status === 'paused')),
      canStart: c.pending > 0,
      hasProgress: c.created + c.failed > 0,
      rev: this.rev,
      stats: { accounts: accounts.length, active: this.workers.size, loggedIn: accounts.filter((x) => LOGGED_IN.includes(x.status) || (x.status === 'done' && x.alive)).length, recipients: c.total, created: c.created, failed: c.failed, pending: c.pending, working: c.working },
      accounts,
    };
  }

  /**
   * UI updates are merged: at most one every `updateMs`. With 3-4 windows logging and
   * changing status many times a second, sending (and redrawing) every single change was
   * keeping the app window and the main process busy.
   */
  emitUpdate(force = false) {
    if (force) this._force = true;
    if (!this.updateMs) return this._flushUpdate();
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this._flushUpdate(); }, this.updateMs);
  }

  _flushUpdate() {
    const snap = this.snapshot();
    const json = JSON.stringify(snap);
    const force = this._force;
    this._force = false;
    if (!force && json === this._last) return;
    this._last = json;
    this.emit('update', snap);
  }

  /** Cheap poll over plain HTTP: which Chrome windows are open and what is in them. */
  async refreshWindows() {
    if (this._refreshing) return; // never pile up polls if Chrome is slow to answer
    this._refreshing = true;
    try {
      await Promise.all(this.accounts.filter((a) => a.port).map(async (acc) => {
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
      }));
    } finally {
      this._refreshing = false;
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
      await sleep(i * this.staggerMs); // one Chrome at a time: starting them together freezes the PC
      await this._open(acc, this.accounts.indexOf(acc));
    }));
    await this.refreshWindows();
  }

  async _open(acc, windowIndex) {
    let browser;
    this.opening.add(acc.id);
    try {
      this._set(acc.id, 'opening', 'Opening Chrome...');
      const port = this._port(acc);
      await this.bs.launch({ port, profileDir: this._profileDir(acc), windowIndex });
      browser = await this.bs.connect(port);
      const page = await this.bs.getMainPage(browser);
      await this.bs.maximize(page);
      const result = await this.bs.fillLogin(page, acc.email, acc.password, this._typingDelay());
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
      this.opening.delete(acc.id);
      if (browser) await this.bs.disconnect(browser);
    }
  }

  // ---------- start / resume ----------
  start() {
    const itemError = validateItem(this.store.data.item);
    if (itemError) throw new Error(itemError);
    if (!this.accounts.length) throw new Error('Add an account first.');
    if (this.stopRequested && this.running) throw new Error('Stopping. Wait for the current orders to finish, then start again.');
    if (!this.rq.hasPending()) throw new Error('There are no pending recipients to process.');

    const targets = this.accounts.filter((a) => !this.isBusy(a));
    if (!targets.length) throw new Error('Every account is already running. Wait for them, or press Stop.');

    if (!this.running) this.stopRequested = false;
    for (const acc of targets) {
      this.queue.push(acc);
      this._set(acc.id, 'queued', 'Waiting for a free slot...');
    }
    this._pump();
    return { started: targets.length };
  }

  /** Starts queued accounts while there are free slots. Each one is reserved its first recipient in order. */
  _pump() {
    let launched = 0;
    while (this.queue.length && this.workers.size < this._limit() && !this.stopRequested) {
      const acc = this.queue.shift();
      this.rq.reserve(acc.id); // round-robin: recipient 1 -> this window, the next one -> the next window
      const delay = launched++ * this.staggerMs;
      const p = this._runAccount(acc, delay)
        .catch(() => {})
        .finally(() => {
          this.rq.releaseFor(acc.id);
          this.workers.delete(acc.id);
          if (!this.running) this.stopRequested = false;
          this._pump();
          this.emitUpdate(true);
        });
      this.workers.set(acc.id, p);
    }
    this.emitUpdate(true);
  }

  async whenIdle() {
    while (this.workers.size) await Promise.allSettled([...this.workers.values()]);
  }

  async _runAccount(acc, delay = 0) {
    const s = this._st(acc.id);
    const item = this.store.data.item;
    const idx = this.accounts.indexOf(acc);
    let browser;
    let closeAfter = false;
    let r = null; // the recipient this window is working on
    let started = false; // true once the Wix order steps for r have begun

    try {
      if (delay) {
        this._set(acc.id, 'connecting', 'Starting shortly...');
        await sleep(delay);
      }
      if (this.stopRequested) { this._set(acc.id, 'paused', 'Stopped before it started. Resume to run it.'); return; }

      this._set(acc.id, 'connecting', 'Connecting to Chrome...');
      const port = this._port(acc);
      let reopened = false;
      if (!(await this.bs.isAlive(port))) {
        this._log(acc, 'Chrome was closed. Reopening it with the saved profile...');
        await this.bs.launch({ port, profileDir: this._profileDir(acc), windowIndex: idx, url: acc.dashboardUrl || DASHBOARD });
        reopened = true;
      }
      this._log(acc, `Connecting to Chrome on port ${port}...`);
      browser = await this.bs.connect(port);
      if (reopened) {
        const first = await this.bs.getMainPage(browser);
        await this.bs.maximize(first);
        await first.waitForSelector(SALES_SELECTOR, { visible: true, timeout: 25000 }).catch(() => {});
      }

      this._set(acc.id, 'connecting', 'Looking for the Wix dashboard tab...');
      const page = await this.bs.findDashboardPage(browser);
      if (!page) {
        const targets = (await this.bs.listTargets(port)) || [];
        const onWix = targets.some((t) => /manage\.wix\.com/.test(t.url));
        this._set(acc.id, 'login', onWix
          ? 'Open your site dashboard (the page with the Sales menu on the left), then start again.'
          : 'Not logged in. Click "Open and fill", log in, then start again.');
        this._log(acc, onWix ? 'No Sales menu found in the Wix tab. Open the site dashboard first.' : 'No logged-in Wix dashboard found.');
        return;
      }
      this._log(acc, 'Dashboard found. Taking recipients from the shared list.');
      page.on('dialog', (d) => d.accept().catch(() => {}));

      const siteId = (/dashboard\/([0-9a-f-]{36})/i.exec(page.url()) || [])[1] || null;
      if (siteId && acc.dashboardUrl !== `${DASHBOARD}/${siteId}`) { acc.dashboardUrl = `${DASHBOARD}/${siteId}`; this.store.save(); }
      await this.bs.keepActive(page); // keeps working while covered by other Chrome windows
      await this.bs.lighten(page, { blockImages: !!this.store.data.settings.blockImages });

      const bot = this.botFactory({ log: (m) => this._log(acc, m), getSiteId: () => siteId, getTypingDelay: () => this._typingDelay() });
      let first = true; // the first order of every session clicks Sales first
      let failsInARow = 0;
      let failedHere = 0;
      let doneHere = 0;

      for (;;) {
        if (this.stopRequested) break;
        r = this.rq.claim(acc.id); // atomic: no other window can get this recipient
        if (!r) break;

        s.current = r.id;
        s.currentName = `${r.firstName} ${r.lastName}`;
        this._set(acc.id, 'running', `Creating order for ${r.firstName} ${r.lastName} (${doneHere + 1} in this window)`);
        started = true;
        try {
          await bot.createOrderForCustomer(page, {
            itemName: item.name, itemPrice: item.price, itemInfo: item.info, customer: r, isFirst: first,
          });
          this.rq.finish(r, true);
          first = false;
          failsInARow = 0;
          doneHere++;
        } catch (err) {
          this.rq.finish(r, false, err.message);
          first = true;
          failsInARow++;
          failedHere++;
          this._log(acc, `Failed for ${r.firstName} ${r.lastName}: ${err.message}`);
        }
        r = null;
        started = false;
        s.current = null;
        s.currentName = '';
        if (failsInARow >= MAX_FAILS_IN_A_ROW) {
          this._set(acc.id, 'attention', `${MAX_FAILS_IN_A_ROW} orders failed in a row. This window stopped; the others keep going. Check it, then start again.`);
          return;
        }
      }

      if (!this.rq.hasPending()) {
        this._set(acc.id, 'idle', '');
        closeAfter = this.store.data.settings.closeWhenDone && failedHere === 0;
        this._log(acc, failedHere
          ? `No recipients left. ${failedHere} failed here, so Chrome stays open for you to check.`
          : `No recipients left. ${doneHere} created in this window.`);
      } else {
        this._set(acc.id, 'paused', 'Stopped. Resume continues with the next recipient in the shared list.');
      }
    } catch (err) {
      this._set(acc.id, 'error', err.message);
      this._log(acc, `Error: ${err.message}`);
    } finally {
      // A recipient taken but whose order never began goes straight back to the shared list.
      if (r && !started) this.rq.unclaim(r);
      else if (r && r.status === 'working') this.rq.finish(r, false, 'The window stopped in the middle of this order. Check Wix before retrying.');
      s.current = null;
      s.currentName = '';
      if (browser) await this.bs.disconnect(browser);
      if (closeAfter && acc.port) {
        await this.bs.closeChrome(acc.port).catch(() => {});
        this._log(acc, 'Chrome closed.');
      }
    }
  }

  // ---------- stop / restart / shutdown ----------
  stop() {
    if (!this.running) return;
    this.stopRequested = true;
    for (const acc of this.queue) this._set(acc.id, 'paused', 'Not started. Resume to run it.');
    this.queue = [];
    for (const acc of this.accounts) {
      const s = this._st(acc.id);
      if (s.status === 'running') s.message = 'Finishing the current order, then stopping...';
    }
    this.emitUpdate(true);
  }

  restart() {
    if (this.running) throw new Error('Stop the automation first.');
    for (const r of this.recipients) { r.status = 'pending'; r.error = ''; r.by = null; }
    for (const acc of this.accounts) {
      const s = this._st(acc.id);
      if (['done', 'paused', 'attention', 'error'].includes(s.status)) Object.assign(s, { status: 'idle', message: '' });
    }
    this._changed();
  }

  /** Closes every Chrome window this app opened. */
  async shutdown() {
    clearTimeout(this._timer);
    await Promise.allSettled(this.accounts.filter((a) => a.port).map((a) => this.bs.closeChrome(a.port)));
  }
}

module.exports = { Runner };
