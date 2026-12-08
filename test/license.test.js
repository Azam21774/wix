'use strict';
// Offline test of the license login with a fake license server.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LicenseClient } = require('../utils/license');
const { getDeviceId } = require('../utils/deviceId');

const H = 3600000;
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lic-')), 'license.json');
const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });
const down = async () => { throw new Error('ECONNREFUSED'); };

(async () => {
  let clock = Date.parse('2026-12-09T00:00:00Z');
  const future = new Date(clock + 24 * H).toISOString();
  const calls = [];
  let server = reply(200, { success: true, token: 'tok-1', username: 'testuser', expiresAt: future });
  const fetchImpl = async (url, opts) => { calls.push([url.split('/api/')[1], JSON.parse(opts.body)]); return server(); };
  const file = tmp();
  const mk = () => new LicenseClient({ file, deviceId: 'woc-dev', fetchImpl, now: () => clock });

  // activate: sends username, key, device id; saves the token (not in plain sight via info)
  const c = mk();
  const info = await c.activate(' testuser ', '75gv3-rmrpl-2cwt6-lslwc');
  assert.deepStrictEqual(calls[0], ['license/activate', { username: 'testuser', licenseKey: '75GV3-RMRPL-2CWT6-LSLWC', deviceId: 'woc-dev' }]);
  assert.deepStrictEqual([info.loggedIn, info.username, info.expiresAt], [true, 'testuser', future]);
  assert.ok(!('token' in info));
  console.log('ok  1 activate saves the login');

  // after an app restart: validate with the saved token
  server = reply(200, { success: true, username: 'testuser', expiresAt: future });
  const r1 = await mk().validate();
  assert.strictEqual(r1.ok, true);
  assert.deepStrictEqual(calls[1], ['license/validate', { token: 'tok-1' }]);
  console.log('ok  2 saved login is validated after restart');

  // server errors show the server's own message
  for (const [status, msg] of [[401, 'Username or license key is incorrect.'], [409, 'This license key is already activated on another device.'], [403, 'This license has been revoked.']]) {
    server = reply(status, { error: msg });
    await assert.rejects(() => mk().activate('x', 'y'), new RegExp(msg.replace('.', '\\.')));
  }
  console.log('ok  3 activation errors show the server message');

  // offline: works within the grace period, not after it
  server = down;
  clock += 2 * H;
  const r2 = await mk().validate();
  assert.deepStrictEqual([r2.ok, r2.offline], [true, true]);
  clock += 7 * H;
  const r3 = await mk().validate();
  assert.deepStrictEqual([r3.ok, r3.needsLogin, r3.network], [false, false, true]);
  assert.strictEqual(mk().info().loggedIn, true, 'token kept: it may work once online again');
  console.log('ok  4 offline grace period');

  // revoked / moved: token dropped, username kept for the form
  server = reply(403, { error: 'This license is activated on another device.' });
  const r4 = await mk().validate();
  assert.deepStrictEqual([r4.ok, r4.needsLogin, r4.message], [false, true, 'This license is activated on another device.']);
  assert.deepStrictEqual([mk().info().loggedIn, mk().info().username], [false, 'testuser']);
  console.log('ok  5 revoked license logs out, keeps username');

  // expired locally even if the server still says ok; logout
  server = reply(200, { success: true, token: 'tok-2', username: 'testuser', expiresAt: new Date(clock + H).toISOString() });
  await mk().activate('testuser', 'K');
  clock += 2 * H;
  server = reply(200, { success: true, username: 'testuser', expiresAt: new Date(clock - H).toISOString() });
  const r5 = await mk().validate();
  assert.deepStrictEqual([r5.ok, r5.needsLogin], [false, true]);
  server = reply(200, { success: true, token: 'tok-3', username: 'testuser', expiresAt: future.replace('2026-12-10', '2026-12-30') });
  const d = mk(); await d.activate('testuser', 'K'); d.logout();
  assert.strictEqual(mk().info().loggedIn, false);
  assert.strictEqual((await mk().validate()).needsLogin, true);
  console.log('ok  6 expiry and logout');

  // encryption hook is used for the saved token
  const f2 = tmp();
  server = reply(200, { success: true, token: 'secret', username: 'u', expiresAt: future });
  const enc = new LicenseClient({ file: f2, deviceId: 'd', fetchImpl, protect: { encrypt: (t) => `X${Buffer.from(t).toString('hex')}`, decrypt: (t) => Buffer.from(t.slice(1), 'hex').toString() } });
  await enc.activate('u', 'k');
  assert.ok(!fs.readFileSync(f2, 'utf8').includes('secret'));
  console.log('ok  7 token is stored encrypted');

  // device id: stable, hashed
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-'));
  const a = getDeviceId(dir); const b = getDeviceId(dir);
  assert.strictEqual(a, b);
  assert.match(a, /^woc-[0-9a-f]{32}$/);
  console.log('ok  8 device id is stable');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
