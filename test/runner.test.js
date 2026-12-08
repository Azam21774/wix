'use strict';
// Offline logic test: fake Chrome + fake bot, real Runner / Store / parsing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../utils/store');
const { Runner } = require('../utils/runner');

const SITE = 'https://manage.wix.com/dashboard/1e727769-ebee-4e46-99af-e789e1a60979/home';
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-')), 'state.json');

function setup(file, { loggedIn = true, onOrder, seed = true } = {}) {
  const store = new Store(file);
  const calls = { launch: [], close: [], fill: [] };
  const bs = {
    isAlive: async () => true,
    connect: async (port) => ({ port }),
    disconnect: async () => {},
    getMainPage: async (b) => ({ url: () => SITE, port: b.port, waitForSelector: async () => {} }),
    maximize: async () => {},
    findDashboardPage: async (b) => (loggedIn ? { url: () => SITE, port: b.port, on() {}, bringToFront: async () => {}, waitForSelector: async () => {} } : null),
    fillLogin: async (_p, email) => { calls.fill.push(email); return 'filled'; },
    listTargets: async () => [{ title: 'Wix', url: SITE }],
    launch: async (o) => { calls.launch.push(o.port); return true; },
    closeChrome: async (port) => { calls.close.push(port); },
  };
  const created = []; // "port:email"
  const botFactory = () => ({
    createOrderForCustomer: async (page, { customer }) => {
      if (onOrder) await onOrder(customer, page);
      created.push(`${page.port}:${customer.email}`);
    },
  });
  const runner = new Runner({ store, profilesDir: os.tmpdir(), bs, botFactory });
  if (seed && !store.data.accounts.length) {
    store.data.item = { name: 'Ring', price: '49.99', info: '' };
    runner.addAccounts('a1@x.com:pass:word\na2@x.com:pw2');
    const [a1, a2] = store.data.accounts;
    runner.addRecipients(a1.id, 'A,One,a1-r1@x.com\nB,Two,a1-r2@x.com\nC,Three,a1-r3@x.com');
    runner.addRecipients(a2.id, 'D,Four,a2-r1@x.com\nE,Five,a2-r2@x.com');
  }
  return { runner, store, created, calls, bs };
}

(async () => {
  // 1) every account only processes its own recipients
  {
    const { runner, store, created } = setup(tmp());
    assert.strictEqual(store.data.accounts[0].password, 'pass:word', 'password with ":" kept');
    runner.start();
    await runner.whenIdle();
    const [p1, p2] = store.data.accounts.map((a) => a.port || runner._port(a));
    assert.deepStrictEqual(created.filter((c) => c.startsWith(`${p1}:`)).sort(), [1, 2, 3].map((n) => `${p1}:a1-r${n}@x.com`));
    assert.deepStrictEqual(created.filter((c) => c.startsWith(`${p2}:`)).sort(), [1, 2].map((n) => `${p2}:a2-r${n}@x.com`));
    assert.ok(runner.snapshot().accounts.every((a) => a.status === 'done'));
    console.log('ok  1 each account only handles its own recipients');
  }

  // 2) stop finishes the order in progress; resume continues with the next recipient (also after an app restart)
  {
    const file = tmp();
    let release;
    let entered;
    const gotIn = new Promise((r) => { entered = r; });
    const first = setup(file, {
      onOrder: async (c) => { if (c.email === 'a1-r2@x.com') { entered(); await new Promise((r) => { release = r; }); } },
    });
    first.runner.start();
    await gotIn;
    first.runner.stop();
    assert.strictEqual(first.runner.snapshot().stopping, true);
    release(); // the order in progress completes
    await first.runner.whenIdle();
    const a1 = first.store.data.accounts[0];
    assert.deepStrictEqual(a1.recipients.map((r) => r.status), ['created', 'created', 'pending'], 'in-flight order finished, next one untouched');
    assert.strictEqual(first.runner.snapshot().canResume, true);
    assert.strictEqual(first.runner.snapshot().accounts[0].status, 'paused');

    const second = setup(file, { seed: false }); // "app restart"
    assert.strictEqual(second.runner.snapshot().canResume, true);
    second.runner.start();
    await second.runner.whenIdle();
    const all = [...first.created, ...second.created].map((c) => c.split(':')[1]).sort();
    assert.deepStrictEqual(all, ['a1-r1@x.com', 'a1-r2@x.com', 'a1-r3@x.com', 'a2-r1@x.com', 'a2-r2@x.com'], 'nothing twice, nothing missed');
    assert.ok(!second.created.some((c) => /a1-r[12]@/.test(c)), 'resume starts at the next recipient');
    console.log('ok  2 stop finishes current order, resume starts at the next recipient');
  }

  // 3) Chrome closes when an account finishes (not when it has failures, not when disabled)
  {
    const a = setup(tmp());
    a.runner.start(); await a.runner.whenIdle();
    assert.strictEqual(a.calls.close.length, 2, 'both Chromes closed after finishing');

    const b = setup(tmp(), { onOrder: async (c) => { if (c.email === 'a1-r2@x.com') throw new Error('boom'); } });
    b.runner.start(); await b.runner.whenIdle();
    assert.strictEqual(b.calls.close.length, 1, 'account with a failed order keeps its Chrome open');

    const c = setup(tmp());
    c.store.data.settings.closeWhenDone = false;
    c.runner.start(); await c.runner.whenIdle();
    assert.strictEqual(c.calls.close.length, 0);
    console.log('ok  3 Chrome closes after all orders are created');
  }

  // 4) shutdown closes every Chrome this app opened
  {
    const { runner, calls } = setup(tmp());
    runner.accounts.forEach((a) => runner._port(a));
    await runner.shutdown();
    assert.strictEqual(calls.close.length, 2);
    console.log('ok  4 quitting closes all Chrome windows');
  }

  // 5) 3 failures in a row -> needs attention; failed ones are retried only on request
  {
    const { runner, store } = setup(tmp(), { onOrder: async (c) => { if (c.email.startsWith('a1-')) throw new Error('boom'); } });
    runner.start(); await runner.whenIdle();
    let snap = runner.snapshot();
    assert.strictEqual(snap.accounts[0].status, 'attention');
    assert.strictEqual(snap.accounts[0].failed, 3);
    assert.strictEqual(snap.accounts[1].status, 'done');
    runner.retryFailed(store.data.accounts[0].id);
    assert.strictEqual(runner.snapshot().accounts[0].pending, 3);
    console.log('ok  5 attention after 3 failures, retry failed re-queues');
  }

  // 6) not logged in -> nothing is created
  {
    const { runner, created } = setup(tmp(), { loggedIn: false });
    runner.start(); await runner.whenIdle();
    assert.strictEqual(created.length, 0);
    assert.strictEqual(runner.snapshot().accounts[0].status, 'login');
    console.log('ok  6 not logged in -> waits for login');
  }

  // 7) individual Open and fill touches only that account
  {
    const { runner, store, calls } = setup(tmp());
    await runner.openAndFill(store.data.accounts[1].id);
    assert.deepStrictEqual(calls.fill, ['a2@x.com']);
    assert.strictEqual(calls.launch.length, 1);
    await runner.openAndFillAll();
    assert.strictEqual(calls.fill.length, 3);
    console.log('ok  7 per-account Open and fill');
  }

  // 8) duplicates, restart, validation, removal
  {
    const { runner, store, calls } = setup(tmp());
    const a1 = store.data.accounts[0];
    const r = runner.addRecipients(a1.id, 'A,One,A1-R1@x.com\nnot a line\nZ,Nine,z@x.com');
    assert.deepStrictEqual([r.added, r.duplicates, r.invalid], [1, 1, 1]);
    runner.start(); await runner.whenIdle();
    runner.restart();
    assert.strictEqual(runner.snapshot().stats.pending, 6);
    store.data.item = { name: '', price: '' };
    assert.throws(() => runner.start(), /item name/);
    store.data.item = { name: 'Ring', price: 'abc' };
    assert.throws(() => runner.start(), /price/);
    runner.removeAccount(a1.id);
    assert.strictEqual(runner.snapshot().stats.accounts, 1);
    assert.ok(calls.close.length >= 1);
    console.log('ok  8 duplicates skipped, restart, validation, remove');
  }
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
