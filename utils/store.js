'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULTS = () => ({
  // [{ id, email, password, port, dashboardUrl, recipients: [{ id, firstName, lastName, email, status, error }] }]
  // recipient status: 'pending' | 'created' | 'failed'
  accounts: [],
  item: { name: '', price: '', info: '' },
  settings: { chromePath: '', closeWhenDone: true },
});

/** Tiny JSON file store, written atomically so a crash can never corrupt saved progress. */
class Store {
  constructor(file) {
    this.file = file;
    this.data = DEFAULTS();
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const d = DEFAULTS();
      this.data = {
        accounts: Array.isArray(saved.accounts) ? saved.accounts : d.accounts,
        item: { ...d.item, ...(saved.item || {}) },
        settings: { ...d.settings, ...(saved.settings || {}) },
      };
    } catch { /* first run */ }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Store };
