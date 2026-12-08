'use strict';
// Offline logic test: fake Chrome + fake bot, real Runner / RecipientQueue / Store / parsing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../utils/store');
const { Runner } = require('../utils/runner');

const SITE = 'https://manage.wix.com/dashboard/1e727769-ebee-4e46-99af-e789e1a60979/home';
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-')), 'state.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const lines = (n, from = 1) => Array.from({ length: n }, (_, i) => `R,${from + i},r${from + i}@x.com`).join('\n');

function setup(file, { loggedIn = () => true, onOrder, seed = true, accounts = 3, recipients = 6 } = {}) {
  const store = new Store(file);
  const calls = { launch: [], close: [], fill: [], lighten: 0 };
  const page = (port) => ({ url: () => SITE, port, on() {}, waitForSelector: async () => {} });
  const bs = {
    isAlive: async () => true,
    connect: async (port) => ({ port }),
    disconnect: async () => {},
    getMainPage: async (b) => page(b.port),
    maximize: async () => {},
    keepActive: async () => true,
    lighten: async () => { calls.lighten++; return true; },
    findDashboardPage: async (b) => (loggedIn(b.port) ? page(b.port) : null),
    fillLogin: async (_p, email) => { calls.fill.push(email); return 'filled'; },
    listTargets: async () => [{ title: 'Wix', url: SITE }],
    launch: async (o) => { calls.launch.push(o.port); return true; },
    closeChrome: async (port) => { calls.close.push(port); },
  };
  const created = []; // [port, email] in the order the orders finished
  const started = []; // [port, email] in the order the orders began
  const botFactory = () => ({
    createOrderForCustomer: async (pg, { customer }) => {
      started.push([pg.port, customer.email]);
      if (onOrder) await onOrder(customer, pg.port);
      created.push([pg.port, customer.email]);
    },
  });
  const runner = new Runner({ store, profilesDir: os.tmpdir(), bs, botFactory, staggerMs: 0, updateMs: 0 });
  if (seed && !store.data.accounts.length) {
    store.data.item = { name: 'Ring', price: '49.99', info: '' };
    runner.addAccounts(Array.from({ length: accounts }, (_, i) => `a${i + 1}@x.com:pw${i + 1}`).join('\n'));
    runner.accounts.forEach((a) => runner._port(a));
    runner.addRecipients(lines(recipients));
  }
  const port = (i) => store.data.accounts[i].port;
  return { runner, store, created, started, calls, port };
}

const emailsOf = (list, p) => list.filter(([x]) => x === p).map(([, e]) => e);

(async () => {
  // 1) round-robin first round: recipient 1 -> Chrome 1, 2 -> Chrome 2, 3 -> Chrome 3, 4 -> Chrome 1 ...
  {
    const t = setup(tmp(), { onOrder: () => wait(30) });
    t.runner.start();
    await t.runner.whenIdle();
    assert.deepStrictEqual(t.started.slice(0, 3), [[t.port(0), 'r1@x.com'], [t.port(1), 'r2@x.com'], [t.port(2), 'r3@x.com']]);
    assert.deepStrictEqual(emailsOf(t.started, t.port(0)), ['r1@x.com', 'r4@x.com']);
    assert.deepStrictEqual(emailsOf(t.started, t.port(1)), ['r2@x.com', 'r5@x.com']);
    assert.deepStrictEqual(emailsOf(t.started, t.port(2)), ['r3@x.com', 'r6@x.com']);
    assert.ok(t.runner.snapshot().accounts.every((a) => a.status === 'done'));
    console.log('ok  1 round-robin: R1->Chrome1, R2->Chrome2, R3->Chrome3, R4->Chrome1 ...');
  }

  // 2) windows never wait for each other: a slow window takes fewer, the fast ones take the rest
  {
    const t = setup(tmp(), { recipients: 12, onOrder: (_c, p) => wait(p === t.port(0) ? 200 : 10) });
    t.runner.start();
    await t.runner.whenIdle();
    const slow = emailsOf(t.created, t.port(0));
    assert.deepStrictEqual(slow, ['r1@x.com'], 'slow Chrome 1 only did its first one');
    assert.strictEqual(t.created.length, 12);
    console.log('ok  2 independent windows: free windows pick up the next recipient at once');
  }

  // 3) many recipients, random speeds: every recipient exactly once, none skipped
  {
    const t = setup(tmp(), { accounts: 4, recipients: 120, onOrder: () => wait(Math.random() * 8) });
    t.runner.start();
    await t.runner.whenIdle();
    const done = t.created.map(([, e]) => e).sort();
    const want = Array.from({ length: 120 }, (_, i) => `r${i + 1}@x.com`).sort();
    assert.deepStrictEqual(done, want, 'nothing twice, nothing missed');
    assert.ok(t.store.data.recipients.every((r) => r.status === 'created' && r.by));
    console.log('ok  3 120 recipients over 4 windows: no duplicates, no skips');
  }

  // 4) stop finishes the orders in progress; resume (also after an app restart) continues with the rest
  {
    const file = tmp();
    let release; let entered; const gotIn = new Promise((r) => { entered = r; });
    const first = setup(file, { onOrder: async (c) => { if (c.email === 'r2@x.com') { entered(); await new Promise((r) => { release = r; }); } } });
    first.runner.start();
    await gotIn;
    first.runner.stop();
    assert.strictEqual(first.runner.snapshot().stopping, true);
    release();
    await first.runner.whenIdle();
    const statuses = first.store.data.recipients.map((r) => r.status);
    assert.deepStrictEqual(statuses.slice(0, 3), ['created', 'created', 'created'], 'in-flight orders finished');
    assert.ok(statuses.includes('pending'));
    assert.ok(first.runner.snapshot().accounts.every((a) => a.status === 'paused'));

    const second = setup(file, { seed: false }); // "app restart"
    assert.strictEqual(second.runner.snapshot().canResume, true);
    second.runner.start();
    await second.runner.whenIdle();
    const all = [...first.created, ...second.created].map(([, e]) => e).sort();
    assert.deepStrictEqual(all, ['r1@x.com', 'r2@x.com', 'r3@x.com', 'r4@x.com', 'r5@x.com', 'r6@x.com']);
    console.log('ok  4 stop finishes current orders, resume continues with the shared list');
  }

  // 5) crash in the middle of an order: that recipient is NOT re-ordered automatically
  {
    const file = tmp();
    const a = setup(file);
    a.store.data.recipients[0].status = 'working';
    a.store.save();
    const b = setup(file, { seed: false });
    assert.strictEqual(b.store.data.recipients[0].status, 'failed');
    assert.match(b.store.data.recipients[0].error, /Interrupted/);
    b.runner.start(); await b.runner.whenIdle();
    assert.ok(!b.created.some(([, e]) => e === 'r1@x.com'), 'no second order for the interrupted recipient');
    console.log('ok  5 interrupted order is marked failed, never ordered twice');
  }

  // 6) old per-account lists are merged into the shared list
  {
    const file = tmp();
    fs.writeFileSync(file, JSON.stringify({
      accounts: [
        { id: 'A', email: 'a@x.com', password: 'p', recipients: [{ id: '1', firstName: 'A', lastName: 'B', email: 'one@x.com', status: 'created' }, { id: '2', firstName: 'C', lastName: 'D', email: 'two@x.com', status: 'pending' }] },
        { id: 'B', email: 'b@x.com', password: 'p', recipients: [{ id: '3', firstName: 'A', lastName: 'B', email: 'ONE@x.com', status: 'pending' }, { id: '4', firstName: 'E', lastName: 'F', email: 'three@x.com', status: 'failed', error: 'x' }] },
      ],
      item: { name: 'Ring', price: '1' },
    }));
    const s = new Store(file);
    assert.deepStrictEqual(s.data.recipients.map((r) => [r.email, r.status, r.by]), [['one@x.com', 'created', 'A'], ['two@x.com', 'pending', null], ['three@x.com', 'failed', 'B']]);
    assert.ok(s.data.accounts.every((a) => !('recipients' in a)));
    console.log('ok  6 old per-account recipient lists merge into one (duplicates removed)');
  }

  // 7) a window that is not logged in gives its recipient back; the others create everything
  {
    const t = setup(tmp(), { loggedIn: (p) => p !== t.port(1), onOrder: () => wait(5) });
    t.runner.start(); await t.runner.whenIdle();
    assert.strictEqual(t.created.length, 6);
    assert.strictEqual(emailsOf(t.created, t.port(1)).length, 0);
    assert.strictEqual(t.runner._st(t.store.data.accounts[1].id).status, 'login');
    console.log('ok  7 not-logged-in window releases its recipient to the others');
  }

  // 8) 3 failures in a row stop only that window; the others finish the list
  {
    const t = setup(tmp(), { recipients: 12, onOrder: async (_c, p) => { await wait(5); if (p === t.port(0)) throw new Error('boom'); } });
    t.runner.start(); await t.runner.whenIdle();
    const snap = t.runner.snapshot();
    assert.strictEqual(snap.accounts[0].status, 'attention');
    assert.strictEqual(snap.accounts[0].failed, 3);
    assert.strictEqual(snap.stats.created, 9);
    assert.strictEqual(snap.stats.pending, 0);
    t.runner.retryFailed();
    assert.strictEqual(t.runner.snapshot().stats.pending, 3);
    console.log('ok  8 failing window stops alone, retry failed re-queues');
  }

  // 9) Chrome closes when the list is finished (not with failures, not when disabled); shutdown closes all
  {
    const a = setup(tmp());
    a.runner.start(); await a.runner.whenIdle();
    assert.strictEqual(a.calls.close.length, 3);
    const b = setup(tmp(), { onOrder: async (c) => { if (c.email === 'r1@x.com') throw new Error('boom'); } });
    b.runner.start(); await b.runner.whenIdle();
    assert.strictEqual(b.calls.close.length, 2, 'window with a failed order stays open');
    const c = setup(tmp());
    c.store.data.settings.closeWhenDone = false;
    c.runner.start(); await c.runner.whenIdle();
    assert.strictEqual(c.calls.close.length, 0);
    await c.runner.shutdown();
    assert.strictEqual(c.calls.close.length, 3);
    console.log('ok  9 Chrome closing rules and shutdown');
  }

  // 10) "Accounts at once" limit; stop clears the waiting queue; resume runs the rest
  {
    let running = 0; let peak = 0;
    const t = setup(tmp(), { onOrder: async () => { running++; peak = Math.max(peak, running); await wait(10); running--; } });
    t.store.data.settings.parallel = 2;
    t.runner.start();
    assert.ok(t.runner.snapshot().accounts.some((a) => a.status === 'queued'));
    await t.runner.whenIdle();
    assert.strictEqual(peak, 2);
    assert.strictEqual(t.created.length, 6);

    let release; let entered; const gotIn = new Promise((r) => { entered = r; });
    const u = setup(tmp(), { onOrder: async (c) => { if (c.email === 'r1@x.com') { entered(); await new Promise((r) => { release = r; }); } } });
    u.store.data.settings.parallel = 1;
    u.runner.start(); await gotIn;
    u.runner.stop();
    assert.strictEqual(u.runner.snapshot().accounts[1].status, 'paused');
    release(); await u.runner.whenIdle();
    assert.strictEqual(u.created.length, 1);
    u.runner.start(); await u.runner.whenIdle();
    assert.strictEqual(u.created.length, 6);
    console.log('ok  10 accounts-at-once limit, stop clears the queue, resume');
  }

  // 11) recipients added while running are picked up; duplicates / invalid lines skipped
  {
    let added = false;
    const t = setup(tmp(), { onOrder: async () => { await wait(5); if (!added) { added = true; t.runner.addRecipients(lines(3, 7)); } } });
    const r = t.runner.addRecipients('X,Y,R1@x.com\nnot a line');
    assert.deepStrictEqual([r.added, r.duplicates, r.invalid], [0, 1, 1]);
    t.runner.start(); await t.runner.whenIdle();
    assert.strictEqual(t.created.length, 9);
    assert.throws(() => t.runner.removeAccount('nope'), /not found/);
    t.runner.restart();
    assert.strictEqual(t.runner.snapshot().stats.pending, 9);
    t.store.data.item = { name: '', price: '' };
    assert.throws(() => t.runner.start(), /item name/);
    const list = t.runner.listRecipients({ filter: 'pending', query: 'r9@', limit: 10 });
    assert.strictEqual(list.matched, 1);
    console.log('ok  11 live adds, duplicates, restart, validation, filtered list');
  }

  // 13) Remove from Created: back to Pending, data kept, order history kept, saved, creatable again
  {
    const file = tmp();
    const t = setup(file);
    t.runner.start(); await t.runner.whenIdle();
    assert.strictEqual(t.runner.listRecipients({ filter: 'created' }).matched, 6);
    assert.strictEqual(t.runner.listRecipients().matched, 6, 'created recipients stay in All');
    const r2 = t.store.data.recipients[1];
    const before = { ...r2 };

    assert.deepStrictEqual(t.runner.uncreate([r2.id]), { changed: 1 });
    assert.strictEqual(r2.status, 'pending');
    assert.deepStrictEqual([r2.firstName, r2.lastName, r2.email, r2.id], [before.firstName, before.lastName, before.email, before.id], 'data untouched');
    assert.strictEqual(r2.orders, 1, 'the earlier order is remembered');
    assert.strictEqual(t.runner.listRecipients({ filter: 'created' }).matched, 5);
    assert.strictEqual(t.runner.listRecipients().matched, 6);
    const snap = t.runner.snapshot();
    assert.deepStrictEqual([snap.stats.created, snap.stats.pending, snap.canStart || snap.canResume], [5, 1, true]);
    assert.deepStrictEqual(t.runner.uncreate([r2.id]), { changed: 0 }, 'only created recipients are affected');

    // survives an app restart
    const again = setup(file, { seed: false });
    const saved = again.store.data.recipients.find((x) => x.id === r2.id);
    assert.deepStrictEqual([saved.status, saved.orders], ['pending', 1]);

    // and a new order is created for it on the next start
    again.runner.start(); await again.runner.whenIdle();
    assert.deepStrictEqual(again.created.map(([, e]) => e), ['r2@x.com']);
    assert.deepStrictEqual([saved.status, saved.orders], ['created', 2]);

    // Remove all from Created
    assert.deepStrictEqual(again.runner.uncreate('all'), { changed: 6 });
    assert.strictEqual(again.runner.snapshot().stats.pending, 6);
    assert.strictEqual(again.store.data.recipients.length, 6, 'nothing deleted');
    console.log('ok  13 Remove from Created resets to Pending, keeps data/history, persists, can be ordered again');
  }

  // 14) Remove from Created while windows are running: the running windows pick it up
  {
    let done = false;
    const t = setup(tmp(), { onOrder: async (c) => { await wait(5); if (c.email === 'r6@x.com' && !done) { done = true; t.runner.uncreate([t.store.data.recipients[0].id]); } } });
    t.runner.start(); await t.runner.whenIdle();
    assert.strictEqual(t.created.filter(([, e]) => e === 'r1@x.com').length, 2);
    assert.strictEqual(t.store.data.recipients[0].orders, 2);
    console.log('ok  14 reset while running is picked up by a free window');
  }

  // 12) typing speed: 0 = instant insert, N > 0 = per-character delay, junk = default
  {
    const { typeText, normalizeDelay } = require('../utils/typing');
    const log = [];
    const page = {
      focus: async (sel) => log.push(['focus', sel]),
      keyboard: { sendCharacter: async (t) => log.push(['insert', t]) },
      type: async (sel, t, o) => log.push(['type', t, o.delay]),
      $eval: async () => 'hello',
    };
    await typeText(page, '#f', 'hello', 0);
    await typeText(page, '#f', 'hello', 45);
    assert.deepStrictEqual(log, [['focus', '#f'], ['insert', 'hello'], ['type', 'hello', 45]]);
    const log2 = [];
    const stubborn = { ...page, keyboard: { sendCharacter: async () => log2.push('insert') }, type: async (s2, t, o) => log2.push(['type', t, o.delay]), $eval: async () => '' };
    await typeText(stubborn, '#f', 'hello', 0);
    assert.deepStrictEqual(log2, ['insert', ['type', 'hello', 8]]);
    assert.deepStrictEqual([normalizeDelay('0'), normalizeDelay(''), normalizeDelay('abc'), normalizeDelay(-5), normalizeDelay(99999), normalizeDelay('120')], [0, 30, 30, 0, 1000, 120]);
    console.log('ok  12 typing speed');
  }
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
