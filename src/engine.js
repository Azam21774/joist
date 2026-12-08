'use strict';
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const puppeteer = require('puppeteer-core');

const LOGIN_URL = 'https://pro.joistapp.com/login';
const ESTIMATES_URL = 'https://pro.joistapp.com/dashboard/documents/estimates';

const ROW_SELECTOR = '[data-component-name="document-list-row"]';
const EMAIL_BUTTON_SELECTOR = '[data-tour="email-button"] button';
const TO_INPUT_SELECTOR = 'input[data-testid="toEmail"]';
const CHIP_DELETE_ICON_SELECTOR = '[data-testid="recipientEmailChip"] svg[data-testid="CancelIcon"]';
const SUBJECT_INPUT_SELECTOR = '[data-testid="emailSubject"] input';
const MESSAGE_TEXTAREA_SELECTOR = '[data-testid="emailMessage"] textarea:not([aria-hidden="true"])';
const SEND_BUTTON_SELECTOR = 'button[class*="sendEmailModalComponents_sendButton"]';
const LOGIN_BUTTON_SELECTOR = 'button.Login_submitButton__fMHAq';

class Aborted extends Error {
  constructor() { super('Aborted'); this.aborted = true; }
}

const rawSleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
const toNum = v =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0
    ? undefined
    : Number(v);

// ---------------------------------------------------------------- Chrome / CDP
function getChromePath(custom) {
  if (custom && fs.existsSync(custom)) return custom;
  const c = [];
  if (process.platform === 'darwin') c.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  if (process.platform === 'win32') {
    c.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    );
  }
  if (process.platform === 'linux') c.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  const found = c.find(p => fs.existsSync(p));
  if (!found) throw new Error('Chrome not found. Set the Chrome path in Settings.');
  return found;
}

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

function httpJson(url, timeout = 2000) {
  return new Promise((res, rej) => {
    const req = http
      .get(url, r => {
        let b = '';
        r.on('data', c => (b += c));
        r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
      })
      .on('error', rej);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
}

async function waitForCdp(port, proc, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (proc.exitCode !== null) {
      throw new Error('Chrome exited right after launch. If a Chrome window for this account is still open from before, close it and click Open / Login again.');
    }
    try { await httpJson(`http://127.0.0.1:${port}/json/version`); return; } catch { await rawSleep(300); }
  }
  throw new Error("Chrome's CDP port is not responding.");
}

// Flags that keep every Chrome running at full speed even when its window is behind
// other windows or minimised, so 4-5 Chromes side by side don't slow each other down.
const CHROME_FLAGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-infobars',
  '--start-maximized',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-hang-monitor',
  '--disable-sync',
  '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble',
  '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,Translate,MediaRouter,OptimizationHints'
];

// ---------------------------------------------------------------- Human-like helpers
async function humanClick(page, target) {
  const el = typeof target === 'string' ? await page.$(target) : target;
  if (!el) throw new Error('Element to click not found.');
  await el.evaluate(n => n.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  await rawSleep(rand(400, 800));
  const box = await el.boundingBox();
  if (!box) throw new Error('Element has no visible box.');
  const x = box.x + box.width * (0.25 + Math.random() * 0.5);
  const y = box.y + box.height * (0.25 + Math.random() * 0.5);
  await page.mouse.move(x, y, { steps: rand(15, 30) });
  await rawSleep(rand(80, 250));
  await page.mouse.click(x, y, { delay: rand(40, 120) });
}

async function typeChars(page, text, delay, chk) {
  const fixed = typeof delay === 'number';
  for (const ch of text) {
    chk();
    if (ch === '\n') {
      await page.keyboard.press('Enter');
      if (!fixed) await rawSleep(rand(120, 300));
      continue;
    }
    await page.keyboard.type(ch, { delay: fixed ? delay : rand(40, 140) });
    if (!fixed && Math.random() < 0.04) await rawSleep(rand(200, 400));
  }
}

async function humanType(page, selector, text) {
  await humanClick(page, selector);
  await rawSleep(rand(200, 500));
  await typeChars(page, text, undefined, () => {});
}

async function humanClearAndType(page, selector, text, delay, chk) {
  const el = await page.$(selector);
  if (!el) throw new Error(`Field not found: ${selector}`);
  await humanClick(page, el);
  await rawSleep(rand(150, 300));
  await el.evaluate(node => {
    const proto = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, '');
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await rawSleep(rand(200, 400));
  await typeChars(page, text, delay, chk);
}

// ---------------------------------------------------------------- Engine
//
// Every account has its OWN Chrome (own process, own profile folder, own debugging
// port) and, while a run is active, its OWN worker loop. Workers never wait for each
// other: each one grabs the next batch of pending recipients, sends it in its own
// window, and goes again. An error in one Chrome only affects that Chrome.
//
// Chrome windows are never closed by the bot on errors or when the run finishes.
// They close only when you click Close / Remove, or quit the app.
class Engine extends EventEmitter {
  constructor(store, userDataDir) {
    super();
    this.store = store;
    this.dir = userDataDir;
    this.rt = new Map();       // accountId -> { browser, proc, page, intentional, lastUsed }
    this.opening = new Map();  // accountId -> promise of an Open/Login in progress
    this.workers = new Map();  // accountId -> worker token (one sending loop per Chrome)
    this.runState = 'idle';
    this.abort = false;
    this.pauseReq = false;
    this.pausePromise = null;
    this.resumeFn = null;
    this.parked = 0;
    this.loopPromise = null;
    this.logs = [];
    this._st = null;

    this.d.accounts.forEach(a => { a.status = 'idle'; a.note = ''; });
    this.d.recipients.forEach(r => { if (r.status === 'sending') r.status = 'pending'; });
  }

  get d() { return this.store.data; }
  find(id) { return this.d.accounts.find(a => a.id === id); }

  // ---- state / log plumbing
  snapshot() {
    return {
      accounts: this.d.accounts.map(({ id, email, status, note }) => ({ id, email, status, note, open: this._alive(id) })),
      recipients: this.d.recipients,
      settings: this.d.settings,
      run: { state: this.runState }
    };
  }
  emitState() {
    if (this._st) return;
    this._st = setTimeout(() => { this._st = null; this.emit('state'); }, 100);
  }
  log(msg, level = 'info') {
    const entry = { t: Date.now(), level, msg };
    this.logs.push(entry);
    if (this.logs.length > 400) this.logs.shift();
    this.emit('log', entry);
  }
  setRun(s) { this.runState = s; this.emitState(); }
  setStatus(a, status, note = '') { if (!a) return; a.status = status; a.note = note; this.emitState(); }

  // ---- settings
  saveSettings(s) {
    this.d.settings = { ...this.d.settings, ...s };
    this.store.save();
  }

  // ---- recipients
  addRecipients(text) {
    const have = new Set(this.d.recipients.map(r => r.email.toLowerCase()));
    let added = 0, dup = 0, bad = 0;
    for (const raw of String(text).split(/[\s,;]+/)) {
      const email = raw.trim();
      if (!email) continue;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { bad++; continue; }
      if (have.has(email.toLowerCase())) { dup++; continue; }
      have.add(email.toLowerCase());
      this.d.recipients.push({ email, status: 'pending' });
      added++;
    }
    this.store.save(); this.emitState();
    this.log(`Recipients: ${added} added${dup ? `, ${dup} duplicate skipped` : ''}${bad ? `, ${bad} invalid skipped` : ''}.`);
    return { added, dup, bad };
  }
  removeRecipients(emails) {
    const set = new Set(emails);
    this.d.recipients = this.d.recipients.filter(r => !(set.has(r.email) && r.status !== 'sending'));
    this.store.save(); this.emitState();
  }
  clearRecipients(scope = 'all') {
    this.d.recipients = this.d.recipients.filter(r => {
      if (r.status === 'sending') return true;
      if (scope === 'sent') return r.status !== 'sent';
      return false;
    });
    this.store.save(); this.emitState();
    this.log(scope === 'sent' ? 'Sent recipients cleared.' : 'All recipients cleared.');
  }

  // ---- accounts
  addAccounts(text) {
    let added = 0, bad = 0, dup = 0;
    const ids = [];
    for (const line of String(text).split(/\r?\n/)) {
      const l = line.trim();
      if (!l) continue;
      const i = l.indexOf(':');
      const email = i > 0 ? l.slice(0, i).trim() : '';
      const password = i > 0 ? l.slice(i + 1).trim() : '';
      if (!email || !password) { bad++; continue; }
      if (this.d.accounts.some(a => a.email.toLowerCase() === email.toLowerCase())) { dup++; continue; }
      const id = crypto.randomUUID();
      this.d.accounts.push({ id, email, password, status: 'idle', note: '' });
      ids.push(id);
      added++;
    }
    this.store.save(); this.emitState();
    this.log(`Accounts: ${added} added${dup ? `, ${dup} duplicate` : ''}${bad ? `, ${bad} invalid (expected email:password)` : ''}.`);
    return { added, dup, bad, ids };
  }
  async removeAccount(id) {
    const a = this.find(id);
    if (!a) return;
    await this.closeRuntime(id);
    this.d.accounts = this.d.accounts.filter(x => x.id !== id);
    fs.rm(path.join(this.dir, 'profiles', id), { recursive: true, force: true }, () => {});
    this.store.save(); this.emitState();
    this.log(`Account removed: ${a.email}`, 'warn');
  }

  _alive(id) {
    const r = this.rt.get(id);
    return !!(r && r.browser && r.browser.connected && r.page && !r.page.isClosed());
  }

  // Only used for an explicit Close / Remove / app quit — never on errors.
  async closeRuntime(id) {
    const r = this.rt.get(id);
    const a = this.find(id);
    if (a) a.cdpPort = null;
    if (!r) return;
    r.intentional = true;
    this.rt.delete(id);
    try { if (r.browser) await r.browser.close(); } catch {}
    try { if (r.proc && r.proc.exitCode === null) r.proc.kill(); } catch {}
  }
  async closeAccount(id) {
    const a = this.find(id);
    await this.closeRuntime(id);
    if (a) { this.setStatus(a, 'idle', 'Chrome closed'); this.log(`Chrome closed: ${a.email}`); }
  }

  // Something went wrong for this account. Its Chrome window is LEFT OPEN so you can see
  // what happened; click Open / Login on it to retry in the same window.
  _fail(a, msg) {
    if (!a) return;
    if (this._alive(a.id)) {
      this.setStatus(a, 'inactive', `${msg} (Chrome left open)`);
      this.log(`ERROR: ${a.email} — ${msg}. Chrome left open; click Open / Login to retry.`, 'error');
    } else {
      this.setStatus(a, 'idle', 'Chrome was closed');
      this.log(`${a.email}: Chrome was closed — ${msg}`, 'error');
    }
  }

  // ---- Chrome (one fully separate Chrome per account)
  async _ensureBrowser(a) {
    const existing = this.rt.get(a.id);
    if (existing && existing.browser && existing.browser.connected) {
      if (!existing.page || existing.page.isClosed()) {
        existing.page = (await existing.browser.pages())[0] || (await existing.browser.newPage());
        await this._preparePage(existing.page);
      }
      return existing;
    }
    if (existing) this.rt.delete(a.id);

    // Re-attach to this account's Chrome if it is still running (e.g. after the app restarted).
    if (a.cdpPort) {
      try {
        await httpJson(`http://127.0.0.1:${a.cdpPort}/json/version`, 1500);
        const entry = await this._attach(a, a.cdpPort, null);
        this.log(`${a.email}: re-attached to its open Chrome window.`);
        return entry;
      } catch {
        a.cdpPort = null;
      }
    }

    const port = await freePort();
    const profile = path.join(this.dir, 'profiles', a.id);
    fs.mkdirSync(profile, { recursive: true });
    const proc = spawn(
      getChromePath(this.d.settings.chromePath),
      [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, ...CHROME_FLAGS, 'about:blank'],
      { stdio: 'ignore', detached: true } // own process group: independent of the app and of the other Chromes
    );
    proc.on('error', () => {});
    proc.unref();
    try {
      await waitForCdp(port, proc);
      return await this._attach(a, port, proc);
    } catch (e) {
      try { if (proc.exitCode === null) proc.kill(); } catch {}
      throw e;
    }
  }

  async _attach(a, port, proc) {
    const id = a.id;
    const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null, protocolTimeout: 120000 });
    const entry = { browser, proc, page: null, intentional: false, lastUsed: 0 };
    this.rt.set(id, entry);
    a.cdpPort = port;
    this.store.save();

    browser.on('disconnected', () => {
      if (this.rt.get(id) !== entry || entry.intentional) return;
      this.rt.delete(id);
      const acc = this.find(id);
      if (acc) {
        acc.cdpPort = null;
        this.setStatus(acc, 'idle', 'Chrome was closed');
        this.log(`${acc.email}: Chrome window was closed.`, 'warn');
      }
    });

    const pages = await browser.pages();
    entry.page = pages.find(p => /joistapp\.com/.test(p.url())) || pages[0] || (await browser.newPage());
    await this._preparePage(entry.page);
    return entry;
  }

  async _preparePage(page) {
    page.setDefaultTimeout(30000);
    // Make the page behave as if its window is focused even when it's behind other
    // Chromes, so typing/clicking keeps working in every window at the same time.
    try {
      const s = await page.createCDPSession();
      await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch {}
  }

  // ---- Open / Login: ONLY opens Chrome and logs in. It never starts sending.
  // (If a run is already going, a newly logged-in account simply joins it.)
  openAccount(id, delayMs = 0) {
    const a = this.find(id);
    if (!a || a.status === 'busy') return Promise.resolve();
    if (this.opening.has(id)) return this.opening.get(id);
    if (a.status === 'active' && this._alive(id)) {
      return this.rt.get(id).page.bringToFront().catch(() => {});
    }
    const p = this._open(a, delayMs).finally(() => this.opening.delete(id));
    this.opening.set(id, p);
    return p;
  }

  async _open(a, delayMs) {
    if (delayMs) {
      this.setStatus(a, 'connecting', 'Queued…');
      await rawSleep(delayMs); // stagger launches so 5 Chromes don't all start in the same second
    }
    this.setStatus(a, 'connecting', this._alive(a.id) ? 'Logging in…' : 'Launching Chrome…');
    this.log(`Open/Login: ${a.email}`);
    try {
      const entry = await this._ensureBrowser(a);
      this.setStatus(a, 'connecting', 'Logging in…');
      await this._login(entry.page, a);
      this.setStatus(a, 'active', 'Logged in — ready');
      this.log(`Logged in: ${a.email}`, 'success');
    } catch (e) {
      this._fail(a, e.message);
    }
  }

  // Header "Open / Login" button: logs in every account that isn't logged in yet, all together.
  openAll(ids) {
    const want = ids && ids.length ? new Set(ids) : null;
    const list = this.d.accounts.filter(a =>
      (!want || want.has(a.id)) &&
      !this.opening.has(a.id) &&
      a.status !== 'busy' &&
      !(a.status === 'active' && this._alive(a.id)));
    if (!list.length) return { ok: false, error: 'All accounts are already logged in.' };
    this.log(`Open/Login: ${list.length} account(s) opening and logging in…`);
    list.forEach((a, i) => this.openAccount(a.id, i * 1200));
    return { ok: true, count: list.length };
  }

  async _login(page, a) {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const where = await Promise.race([
      page.waitForSelector('input[name="email"]', { visible: true, timeout: 20000 }).then(() => 'login'),
      page.waitForFunction(() => location.pathname.includes('/dashboard'), { timeout: 20000 }).then(() => 'dash')
    ]).catch(() => null);
    if (!where) throw new Error('Joist login page failed to load.');
    if (where === 'dash') return; // session already saved in this profile

    await rawSleep(rand(800, 1600));
    await humanType(page, 'input[name="email"]', a.email);
    await rawSleep(rand(400, 900));
    await humanType(page, 'input[name="password"]', a.password);
    await rawSleep(rand(700, 1500));
    await page.waitForSelector(LOGIN_BUTTON_SELECTOR, { visible: true });
    if (await page.$eval(LOGIN_BUTTON_SELECTOR, b => b.disabled)) throw new Error('Sign In button disabled.');
    await humanClick(page, LOGIN_BUTTON_SELECTOR);
    try {
      await page.waitForFunction(() => location.pathname.includes('/dashboard'), { timeout: 30000 });
    } catch {
      throw new Error('Login failed — check the email/password.');
    }
  }

  async _openEstimate(page, a) {
    const onList = (() => {
      try { return new URL(page.url()).pathname.replace(/\/+$/, '') === new URL(ESTIMATES_URL).pathname; } catch { return false; }
    })();
    if (!onList) await page.goto(ESTIMATES_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (page.url().includes('/login')) {
      await this._login(page, a);
      await page.goto(ESTIMATES_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    await page.waitForSelector(ROW_SELECTOR, { visible: true, timeout: 30000 });
    await rawSleep(rand(1200, 2200));

    const rows = await page.$$eval(ROW_SELECTOR, rs =>
      rs.map(r => ({
        name: (r.querySelector('[data-component-name="document-list-row-name"] a span[role="button"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
        status: (r.querySelector('[data-component-name="document-list-row-status"]')?.textContent || '').replace(/\s+/g, ' ').trim().toUpperCase()
      }))
    );

    const wanted = (this.d.settings.estimateName || '').replace(/\s+/g, ' ').trim().toLowerCase();
    let idx;
    if (wanted) {
      idx = rows.findIndex(r => r.name.toLowerCase() === wanted);
      if (idx === -1) idx = rows.findIndex(r => r.name.toLowerCase().includes(wanted));
    } else {
      idx = rows.findIndex(r => r.status === 'ISSUED');
      if (idx === -1 && rows.length === 1) idx = 0;
    }
    if (idx === -1) {
      throw new Error(wanted ? `Estimate "${this.d.settings.estimateName}" not found.` : 'No ISSUED estimate found.');
    }
    this.log(`${a.email}: opening "${rows[idx].name}" [${rows[idx].status}]`);
    const handles = await page.$$(ROW_SELECTOR);
    const btn = await handles[idx].$('button[data-testid="openButton"]');
    if (!btn) throw new Error("The estimate's Open button was not found.");
    await humanClick(page, btn);
    await page.waitForSelector(EMAIL_BUTTON_SELECTOR, { visible: true, timeout: 30000 });
  }

  // Make sure this Chrome is on the estimate page with the Email button visible.
  async _ensureEstimate(page, a, chk) {
    if (await page.$(TO_INPUT_SELECTOR)) {
      // a previous stop/error left the email modal half-open
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
    chk();
    const ready = await page
      .waitForSelector(EMAIL_BUTTON_SELECTOR, { visible: true, timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    chk();
    if (!ready) await this._openEstimate(page, a);
  }

  // ---- sending one batch (in this account's own Chrome)
  async _sendBatch(acct, batch) {
    const entry = this.rt.get(acct.id);
    if (!entry || !entry.page || !this._alive(acct.id)) throw new Error('Browser is not connected.');
    const page = entry.page;
    const s = this.d.settings;
    const chk = () => { if (this.abort) throw new Aborted(); };

    await this._ensureEstimate(page, acct, chk);
    await rawSleep(rand(1000, 2000));
    chk();
    await humanClick(page, EMAIL_BUTTON_SELECTOR);
    await page.waitForSelector(TO_INPUT_SELECTOR, { visible: true, timeout: 20000 });
    await rawSleep(rand(800, 1500));
    chk();

    // clear old chips, then add this batch's recipients
    for (let guard = 0; guard < 200; guard++) {
      const icon = await page.$(CHIP_DELETE_ICON_SELECTOR);
      if (!icon) break;
      await humanClick(page, icon);
      await rawSleep(rand(300, 700));
    }
    const rDelay = toNum(s.recipientTypingDelayMs);
    for (const r of batch) {
      chk();
      await page.click(TO_INPUT_SELECTOR);
      if (rDelay === undefined) await rawSleep(rand(200, 400));
      await typeChars(page, r.email, rDelay, chk);
      if (rDelay === undefined) await rawSleep(rand(200, 400));
      await page.keyboard.press('Enter');
      await rawSleep(rDelay === undefined ? rand(300, 600) : 150);
    }

    const tDelay = toNum(s.typingDelayMs);
    chk();
    await humanClearAndType(page, SUBJECT_INPUT_SELECTOR, s.subject || '', tDelay, chk);
    chk();
    await humanClearAndType(page, MESSAGE_TEXTAREA_SELECTOR, s.message || '', tDelay, chk);
    chk();

    await rawSleep(rand(800, 1500));
    await page.waitForSelector(SEND_BUTTON_SELECTOR, { visible: true, timeout: 15000 });
    chk(); // last abort point — after the click the batch counts as sent
    await humanClick(page, SEND_BUTTON_SELECTOR);
    batch.forEach(r => (r.status = 'sent'));
    this.store.save(); this.emitState();

    await rawSleep(2000);
    try { await page.waitForSelector(TO_INPUT_SELECTOR, { hidden: true, timeout: 15000 }); } catch {}
    await rawSleep(rand(1200, 2200));
  }

  // ---- run control
  sleep(ms, breakOnPause = false) {
    return new Promise((res, rej) => {
      const end = Date.now() + ms;
      const t = setInterval(() => {
        if (this.abort) { clearInterval(t); rej(new Aborted()); }
        else if ((breakOnPause && this.pauseReq) || Date.now() >= end) { clearInterval(t); res(); }
      }, 100);
    });
  }

  _checkPaused() {
    if (this.pauseReq && this.runState === 'pausing' && this.parked >= this.workers.size) {
      this.setRun('paused');
      this.log('Paused — every Chrome finished its current batch.', 'warn');
    }
  }

  // Each worker stops here between batches when Pause/Stop is pressed.
  async _gate() {
    if (this.abort) throw new Aborted();
    if (this.pauseReq && this.pausePromise) {
      this.parked++;
      this._checkPaused();
      try { await this.pausePromise; } finally { this.parked--; }
      if (this.abort) throw new Aborted();
    }
  }

  _claim(size) {
    const batch = [];
    for (const r of this.d.recipients) {
      if (r.status !== 'pending') continue;
      r.status = 'sending';
      batch.push(r);
      if (batch.length >= size) break;
    }
    return batch;
  }

  async _batchDelay() {
    const ms = toNum(this.d.settings.batchDelayMs);
    const wait = ms === undefined ? rand(2000, 4000) : ms;
    if (wait > 0) await this.sleep(wait, true);
  }

  // One independent sending loop per Chrome.
  async _worker(acct, token) {
    const id = acct.id;
    let fails = 0;
    try {
      while (true) {
        await this._gate();
        if (acct.status !== 'active' || !this._alive(id)) return;
        const size = Math.max(1, toNum(this.d.settings.batchSize) || 10);
        const batch = this._claim(size);
        if (!batch.length) return; // nothing left for this Chrome
        this.setStatus(acct, 'busy', `Sending ${batch.length} recipients…`);
        this.log(`Batch (${batch.length}) → ${acct.email}`);
        try {
          await this._sendBatch(acct, batch);
          fails = 0;
          const e = this.rt.get(id);
          if (e) e.lastUsed = Date.now();
          if (acct.status === 'busy') this.setStatus(acct, 'active', 'Ready');
          this.log(`Sent ${batch.length} recipients ✔ (${acct.email})`, 'success');
        } catch (e) {
          batch.forEach(r => { if (r.status === 'sending') r.status = 'pending'; });
          this.store.save(); this.emitState();
          if (e.aborted) {
            if (acct.status === 'busy' && this._alive(id)) this.setStatus(acct, 'active', 'Ready');
            throw e;
          }
          if (!this._alive(id)) {
            this.log(`${acct.email}: Chrome closed during a batch — its recipients go back to the queue.`, 'warn');
            return;
          }
          fails++;
          this.log(`${acct.email}: batch failed — ${e.message}. Recipients returned to the queue.`, 'error');
          if (fails >= 2) { this._fail(acct, `Stopped after repeated errors: ${e.message}`); return; }
          // try to recover in the SAME window (re-open the estimate, re-login if needed)
          this.setStatus(acct, 'busy', 'Recovering…');
          try {
            await this._openEstimate(this.rt.get(id).page, acct);
            this.setStatus(acct, 'active', 'Ready');
          } catch (e2) {
            this._fail(acct, e2.message);
            return;
          }
          continue;
        }
        if (this.d.recipients.some(r => r.status === 'pending')) await this._batchDelay();
      }
    } finally {
      if (this.workers.get(id) === token) this.workers.delete(id);
      this._checkPaused();
    }
  }

  // Supervisor: starts a worker for every logged-in Chrome and keeps going until all
  // recipients are sent. Accounts that log in mid-run join automatically.
  async _loop(openClosed) {
    const d = this.d;
    try {
      if (openClosed) {
        const closed = d.accounts.filter(a => a.status === 'idle' && !this.opening.has(a.id));
        if (closed.length) {
          this.log(`${closed.length} closed account(s) opening — each starts sending as soon as it is logged in.`);
          closed.forEach((a, i) => this.openAccount(a.id, i * 1200));
        }
      }
      while (true) {
        if (this.abort) throw new Aborted();
        const pending = d.recipients.some(r => r.status === 'pending');
        const sending = d.recipients.some(r => r.status === 'sending');

        if (!this.pauseReq && pending) {
          for (const a of d.accounts) {
            if (a.status === 'active' && this._alive(a.id) && !this.workers.has(a.id)) {
              const token = {};
              this.workers.set(a.id, token);
              token.p = this._worker(a, token).catch(e => { if (!e.aborted) this.log(`${a.email}: ${e.message}`, 'error'); });
            }
          }
        }
        if (this.pauseReq) this._checkPaused();

        if (!pending && !sending && this.workers.size === 0) {
          this.setRun('done');
          this.log('All recipients processed ✔ — Chrome windows stay open.', 'success');
          return;
        }

        if (!this.pauseReq) {
          if (this.workers.size === 0 && pending) {
            if (this.runState !== 'waiting' && this.opening.size === 0) {
              this.setRun('waiting');
              this.log('No logged-in account. Click Open / Login — remaining recipients continue from where they left off.', 'warn');
            }
          } else if (this.runState === 'waiting' && this.workers.size > 0) {
            this.setRun('running');
            this.log('Account available, continuing.', 'success');
          }
        }
        await rawSleep(300);
      }
    } catch (e) {
      if (!e.aborted) this.log(`Engine error: ${e.message}`, 'error');
      this.setRun('stopped');
    } finally {
      await Promise.allSettled([...this.workers.values()].map(w => w.p));
      this.workers.clear();
      this.parked = 0;
      d.recipients.forEach(r => { if (r.status === 'sending') r.status = 'pending'; });
      this.loopPromise = null;
      this.store.save();
      this.emitState();
    }
  }

  start() {
    if (this.loopPromise) return { ok: true };
    const s = this.d.settings;
    if (!this.d.accounts.length) return { ok: false, error: 'Add at least one account first.' };
    if (!this.d.recipients.some(r => r.status === 'pending')) return { ok: false, error: 'No pending recipients.' };
    if (!(s.subject || '').trim()) return { ok: false, error: 'Subject is empty.' };
    if (!(s.message || '').trim()) return { ok: false, error: 'Message is empty.' };
    this.abort = false;
    this.pauseReq = false;
    this.pausePromise = null;
    this.parked = 0;
    this.setRun('running');
    this.log('Started — every logged-in Chrome sends in parallel.', 'success');
    this.loopPromise = this._loop(true);
    return { ok: true };
  }

  pause() {
    if (!['running', 'waiting'].includes(this.runState)) return { ok: false };
    this.pauseReq = true;
    this.pausePromise = new Promise(r => (this.resumeFn = r));
    this.setRun('pausing');
    this.log('Pause requested — each Chrome pauses after its current batch.', 'warn');
    this._checkPaused();
    return { ok: true };
  }

  _release() {
    this.pauseReq = false;
    const fn = this.resumeFn;
    this.resumeFn = null;
    this.pausePromise = null;
    if (fn) fn();
  }

  resume() {
    if (this.runState === 'paused' || this.runState === 'pausing') {
      this._release();
      this.setRun('running');
      this.log('Resumed.', 'success');
      return { ok: true };
    }
    return this.start(); // stopped -> continue from where it left off (pending recipients)
  }

  async stop() {
    if (!this.loopPromise) {
      if (this.runState !== 'idle' && this.runState !== 'done') this.setRun('stopped');
      return { ok: true };
    }
    this.log('Stopping…', 'warn');
    this.abort = true;
    this._release();
    this.setRun('stopping');
    try { await this.loopPromise; } catch {}
    this.abort = false;
    this.setRun('stopped');
    this.log('Stopped. Chrome windows stay open. Click Resume to continue from where it stopped.', 'warn');
    return { ok: true };
  }

  async restart() {
    await this.stop();
    this.d.recipients.forEach(r => (r.status = 'pending'));
    this.store.save();
    this.setRun('idle');
    this.log('Restart: all recipients reset to pending, starting from the beginning.', 'warn');
    return this.start();
  }

  async shutdown() {
    try { await this.stop(); } catch {}
    await Promise.allSettled([...this.rt.keys()].map(id => this.closeRuntime(id)));
    this.store.flush();
  }
}

module.exports = { Engine };
