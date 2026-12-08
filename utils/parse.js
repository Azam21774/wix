'use strict';

const cleanLines = (text) =>
  String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/** email:password per line (the password may itself contain ':'). */
function parseAccountLines(text) {
  const entries = [];
  let invalid = 0;
  for (const line of cleanLines(text)) {
    const idx = line.indexOf(':');
    const email = idx > 0 ? line.slice(0, idx).trim() : '';
    const password = idx > 0 ? line.slice(idx + 1).trim() : '';
    if (!email.includes('@') || !password) { invalid++; continue; }
    entries.push({ email, password });
  }
  return { entries, invalid };
}

/** firstname,lastname,email per line. */
function parseRecipientLines(text) {
  const entries = [];
  let invalid = 0;
  for (const line of cleanLines(text)) {
    const [firstName, lastName, email] = line.split(',').map((s) => s.trim());
    if (!firstName || !lastName || !email || !email.includes('@')) { invalid++; continue; }
    entries.push({ firstName, lastName, email });
  }
  return { entries, invalid };
}

/** Returns an error message, or null when the item is usable. */
function validateItem(item) {
  const name = String((item && item.name) || '').trim();
  const price = String((item && item.price) || '').trim();
  if (!name) return 'Enter the item name in the Item tab.';
  if (!price || !Number.isFinite(Number(price))) return 'Enter the item price as a number, for example 49.99.';
  return null;
}

module.exports = { parseAccountLines, parseRecipientLines, validateItem };
