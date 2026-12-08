'use strict';
/**
 * License login against the license API (see README > License).
 *
 *   activate(username, licenseKey)  first login on this PC -> saves the token
 *   validate()                      checks the saved token (at start-up and every 5 minutes)
 *   info()                          who is logged in and until when (no network)
 *   logout()                        forgets the token on this PC
 *
 * The token is stored encrypted (Electron safeStorage) when the OS supports it.
 * If the server cannot be reached (no internet, server down) the app keeps working for
 * OFFLINE_GRACE_MS after the last successful check, but never past the license expiry.
 */
const fs = require('fs');
const path = require('path');

const API_BASE = 'https://ougnvhvbejiibxtdrdld.supabase.co/functions/v1/license-api';
const OFFLINE_GRACE_MS = 6 * 60 * 60 * 1000; // 6 hours
const TIMEOUT_MS = 15000;

class LicenseError extends Error {
  constructor(message, { status = 0, network = false } = {}) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

const plain = { encrypt: (s) => `plain:${s}`, decrypt: (s) => String(s).replace(/^plain:/, '') };

class LicenseClient {
  /**
   * @param file      where the login is saved (license.json in the app data folder)
   * @param deviceId  this PC's id (utils/deviceId.js)
   * @param protect   { encrypt(string) -> string, decrypt(string) -> string } (Electron safeStorage)
   * @param fetchImpl fetch (injectable for tests)
   */
  constructor({ file, deviceId, protect = plain, fetchImpl = globalThis.fetch, baseUrl = API_BASE, now = () => Date.now() }) {
    this.file = file;
    this.deviceId = deviceId;
    this.protect = protect;
    this.fetch = fetchImpl;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.now = now;
    this.data = this._load();
  }

  _load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { return {}; }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }

  _token() {
    if (!this.data.token) return null;
    try { return this.protect.decrypt(this.data.token); } catch { return null; }
  }

  async _post(route, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch {
      throw new LicenseError('Cannot reach the license server. Check your internet connection and try again.', { network: true });
    } finally {
      clearTimeout(timer);
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty or not JSON */ }
    if (!res.ok || data.success === false) {
      const msg = data.error || data.message || `License server error (${res.status}).`;
      throw new LicenseError(msg, { status: res.status, network: res.status >= 500 });
    }
    return data;
  }

  /** Who is logged in (from the saved file, no network). */
  info() {
    const d = this.data;
    return {
      loggedIn: !!d.token,
      username: d.username || '',
      expiresAt: d.expiresAt || null,
      lastCheckedAt: d.lastOkAt || null,
      deviceId: this.deviceId,
    };
  }

  async activate(username, licenseKey) {
    username = String(username || '').trim();
    licenseKey = String(licenseKey || '').trim().toUpperCase();
    if (!username || !licenseKey) throw new LicenseError('Enter your username and license key.');
    const data = await this._post('/api/license/activate', { username, licenseKey, deviceId: this.deviceId });
    if (!data.token) throw new LicenseError('The license server did not return an activation. Try again.');
    this.data = {
      username: data.username || username,
      token: this.protect.encrypt(data.token),
      expiresAt: data.expiresAt || null,
      lastOkAt: this.now(),
    };
    this._save();
    return this.info();
  }

  /**
   * @returns { ok: true, offline?: true, ...info } or { ok: false, message, needsLogin }
   *   needsLogin: the token is gone or rejected, so the login page must be shown.
   */
  async validate() {
    const token = this._token();
    if (!token) return { ok: false, needsLogin: true, message: '' };
    const now = this.now();
    const expired = () => this.data.expiresAt && Date.parse(this.data.expiresAt) <= now;
    try {
      const data = await this._post('/api/license/validate', { token });
      if (data.username) this.data.username = data.username;
      if (data.expiresAt) this.data.expiresAt = data.expiresAt;
      this.data.lastOkAt = now;
      this._save();
      if (expired()) return this._reject('This license has expired. Ask the administrator to extend it.');
      return { ok: true, ...this.info() };
    } catch (err) {
      if (err.network) {
        // Offline: allow a short grace period after the last successful check.
        const recent = this.data.lastOkAt && now - this.data.lastOkAt < OFFLINE_GRACE_MS;
        if (recent && !expired()) return { ok: true, offline: true, ...this.info() };
        return { ok: false, needsLogin: false, network: true, message: err.message };
      }
      return this._reject(err.message);
    }
  }

  _reject(message) {
    // The token is no good any more; keep the username so the login form is pre-filled.
    this.data = { username: this.data.username || '' };
    this._save();
    return { ok: false, needsLogin: true, message };
  }

  logout() {
    this.data = { username: this.data.username || '' };
    this._save();
  }
}

module.exports = { LicenseClient, LicenseError, API_BASE, OFFLINE_GRACE_MS };
