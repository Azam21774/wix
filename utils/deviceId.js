'use strict';
/**
 * A stable id for this PC, sent with the license activation so one key works on one PC.
 * It comes from the operating system's own machine id, so it stays the same when the
 * portable exe is moved, renamed or its data folder is deleted. The raw id never leaves
 * the PC: only a hash of it is sent.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function machineId() {
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    if (process.platform === 'win32') {
      const out = run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64']);
      const m = /MachineGuid\s+REG_SZ\s+([0-9a-f-]+)/i.exec(out);
      if (m) return m[1];
    } else if (process.platform === 'darwin') {
      const out = run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (m) return m[1];
    } else {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        const id = fs.existsSync(f) && fs.readFileSync(f, 'utf8').trim();
        if (id) return id;
      }
    }
  } catch { /* fall through */ }
  return null;
}

/** @param dataDir app data folder, used only if the OS id cannot be read */
function getDeviceId(dataDir) {
  let raw = machineId();
  if (!raw) {
    const file = path.join(dataDir, 'device-id');
    try { raw = fs.readFileSync(file, 'utf8').trim(); } catch { /* none yet */ }
    if (!raw) {
      raw = `${os.hostname()}-${crypto.randomUUID()}`;
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, raw);
    }
  }
  return `woc-${crypto.createHash('sha256').update(`wix-order-console:${raw}`).digest('hex').slice(0, 32)}`;
}

module.exports = { getDeviceId };
