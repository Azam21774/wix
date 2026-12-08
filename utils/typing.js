'use strict';

/**
 * Types text into a field.
 *   delayMs = 0   -> the whole text is inserted at once (instant)
 *   delayMs > 0   -> one character at a time, waiting delayMs between characters
 * The field is focused first; any text selected in it (for example after a triple click) is replaced.
 */
async function typeText(page, selector, text, delayMs) {
  const value = String(text);
  const ms = Number(delayMs);
  if (!(ms > 0)) {
    await page.focus(selector);
    await page.keyboard.sendCharacter(value);
    // Some fields (masked or custom inputs) ignore a pasted-style insert. If the field did not
    // take the text, type it normally so the order never fails because of instant mode.
    const got = await page.$eval(selector, (el) => ('value' in el ? el.value : null)).catch(() => null);
    if (got === null || got === value) return;
    await page.$eval(selector, (el) => el.select && el.select()).catch(() => {});
    await page.type(selector, value, { delay: 8 });
    return;
  }
  await page.type(selector, value, { delay: ms });
}

/** Settings value -> a safe number of milliseconds (0 to 1000, default 30). */
function normalizeDelay(value, fallback = 30) {
  if (value === '' || value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1000, Math.max(0, Math.round(n)));
}

module.exports = { typeText, normalizeDelay };
