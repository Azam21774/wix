'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULTS = () => ({
  // [{ id, email, password, port, dashboardUrl }]
  accounts: [],
  // ONE recipient list shared by every account / Chrome window.
  // [{ id, firstName, lastName, email, status, error, by }]
  //   status: 'pending' | 'working' | 'created' | 'failed'
  //   by:     id of the account (Chrome window) that took / created it
  recipients: [],
  item: { name: '', price: '', info: '' },
  settings: { chromePath: '', closeWhenDone: true, typingDelay: 30, parallel: 0, blockImages: false },
});

const RANK = { created: 3, working: 2, failed: 1, pending: 0 };

/**
 * Older versions kept a separate recipient list inside every account.
 * Merge them into the single shared list (same email twice = one recipient, the most
 * advanced status wins, so a recipient that already got an order is never ordered again).
 */
function migrateRecipients(saved) {
  const list = Array.isArray(saved.recipients) ? saved.recipients.slice() : [];
  const byEmail = new Map(list.map((r) => [String(r.email).toLowerCase(), r]));
  for (const acc of Array.isArray(saved.accounts) ? saved.accounts : []) {
    for (const r of Array.isArray(acc.recipients) ? acc.recipients : []) {
      const key = String(r.email).toLowerCase();
      const moved = { ...r, by: r.status === 'pending' ? null : acc.id };
      const have = byEmail.get(key);
      if (!have) { byEmail.set(key, moved); list.push(moved); continue; }
      if ((RANK[moved.status] || 0) > (RANK[have.status] || 0)) Object.assign(have, moved, { id: have.id });
    }
    delete acc.recipients;
  }
  return list;
}

/**
 * Crash safety: a recipient saved as 'working' was in the middle of its order when the app
 * stopped. Wix may or may not have created that order, so it is NOT put back as pending
 * (that could create a duplicate). It is marked failed with a clear note; "Retry failed"
 * re-queues it once you have checked Wix.
 */
function recoverInterrupted(list) {
  for (const r of list) {
    if (r.status === 'working') {
      r.status = 'failed';
      r.error = 'Interrupted while its order was being created. Check Wix, then use "Retry failed" if no order exists.';
    }
    if (!['pending', 'created', 'failed'].includes(r.status)) r.status = 'pending';
    if (r.by === undefined) r.by = null;
    if (r.error === undefined) r.error = '';
    if (typeof r.orders !== 'number') r.orders = r.status === 'created' ? 1 : 0;
  }
  return list;
}

/** Tiny JSON file store, written atomically so a crash can never corrupt saved progress. */
class Store {
  constructor(file) {
    this.file = file;
    this.data = DEFAULTS();
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const d = DEFAULTS();
      const recipients = recoverInterrupted(migrateRecipients(saved));
      this.data = {
        accounts: Array.isArray(saved.accounts) ? saved.accounts : d.accounts,
        recipients,
        item: { ...d.item, ...(saved.item || {}) },
        settings: { ...d.settings, ...(saved.settings || {}) },
      };
    } catch { /* first run */ }
  }

  /** Compact JSON (no pretty printing): large recipient lists save in a few milliseconds. */
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Store, migrateRecipients, recoverInterrupted };
