'use strict';
// License login: activates a license key once per PC, then re-validates the saved
// token every few minutes. Only the USER endpoints are used here — admin endpoints
// must never be put inside the app, because anyone can unpack an exe.
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const API_BASE = 'https://ougnvhvbejiibxtdrdld.supabase.co/functions/v1/license-api';
const OFFLINE_GRACE_MS = 30 * 60 * 1000; // keep working through short internet drops
const REQUEST_TIMEOUT_MS = 15000;

// Stable ID for this computer, so a key only works on one PC.
function machineRaw() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true });
      const m = out.match(/MachineGuid\s+REG_SZ\s+([\w-]+)/i);
      if (m) return m[1];
    } else if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' });
      const m = out.match(/"IOPlatformUUID" = "([^"]+)"/);
      if (m) return m[1];
    } else {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v; } catch {}
      }
    }
  } catch {}
  return null;
}

class License extends EventEmitter {
  constructor(dir, { safeStorage = null, apiBase = API_BASE } = {}) {
    super();
    this.file = path.join(dir, 'license.json');
    this.safe = safeStorage && safeStorage.isEncryptionAvailable() ? safeStorage : null;
    this.api = apiBase;
    this.data = this._load();
    const raw = machineRaw() || this.data.fallbackId || (this.data.fallbackId = crypto.randomUUID());
    this.deviceId = crypto.createHash('sha256').update(`joist-mailer|${raw}|${os.platform()}`).digest('hex').slice(0, 32);
    this._save();
  }

  _load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { return {}; }
  }
  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch {}
  }

  get token() {
    const t = this.data.token;
    if (!t) return null;
    if (this.data.tokenEnc) {
      try { return this.safe ? this.safe.decryptString(Buffer.from(t, 'base64')) : null; } catch { return null; }
    }
    return t;
  }
  set token(v) {
    if (!v) { delete this.data.token; delete this.data.tokenEnc; return; }
    if (this.safe) { this.data.token = this.safe.encryptString(v).toString('base64'); this.data.tokenEnc = true; }
    else { this.data.token = v; this.data.tokenEnc = false; }
  }

  info() {
    return { username: this.data.username || '', expiresAt: this.data.expiresAt || null, deviceId: this.deviceId, loggedIn: !!this.token };
  }

  async _post(route, body) {
    try {
      const res = await fetch(`${this.api}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      let data = {};
      try { data = await res.json(); } catch {}
      if (res.ok && data.success !== false) return { ok: true, status: res.status, data };
      return { ok: false, status: res.status, error: data.error || data.message || `License server error (${res.status}).` };
    } catch {
      return { ok: false, network: true, error: 'Cannot reach the license server. Check your internet connection.' };
    }
  }

  async activate(username, licenseKey) {
    username = String(username || '').trim();
    licenseKey = String(licenseKey || '').trim().toUpperCase();
    if (!username || !licenseKey) return { ok: false, error: 'Enter your username and license key.' };
    const r = await this._post('/api/license/activate', { username, licenseKey, deviceId: this.deviceId });
    this.data.username = username;
    if (!r.ok) { this._save(); return r; }
    if (!r.data.token) { this._save(); return { ok: false, error: 'License server did not return a token.' }; }
    this.token = r.data.token;
    this.data.username = r.data.username || username;
    this.data.expiresAt = r.data.expiresAt || null;
    this.data.lastOk = Date.now();
    this._save();
    return { ok: true, ...this.info() };
  }

  async validate() {
    const token = this.token;
    if (!token) return { ok: false, error: null };
    const r = await this._post('/api/license/validate', { token });
    if (r.ok) {
      if (r.data.username) this.data.username = r.data.username;
      if (r.data.expiresAt) this.data.expiresAt = r.data.expiresAt;
      this.data.lastOk = Date.now();
      this._save();
      return { ok: true, ...this.info() };
    }
    if (r.network) {
      const notExpired = !this.data.expiresAt || new Date(this.data.expiresAt).getTime() > Date.now();
      if (notExpired && this.data.lastOk && Date.now() - this.data.lastOk < OFFLINE_GRACE_MS) {
        return { ok: true, offline: true, ...this.info() };
      }
      return r; // keep the token: it may still be valid once the internet is back
    }
    // 401/403: revoked, expired, moved to another device, or invalid -> must log in again
    this.token = null;
    this._save();
    return r;
  }

  logout() {
    this.token = null;
    delete this.data.lastOk;
    this._save();
  }
}

module.exports = { License, API_BASE };
