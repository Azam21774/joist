'use strict';
const { app, BrowserWindow, ipcMain, dialog, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const { Store } = require('./src/store');
const { Engine } = require('./src/engine');
const { License } = require('./src/license');

let win = null;
let engine = null;
let license = null;
let licensed = false;
let watchTimer = null;
let expiryTimer = null;
const VALIDATE_EVERY_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------- license gate
function showLogin(query = {}) {
  licensed = false;
  if (win && !win.isDestroyed()) win.loadFile(path.join(__dirname, 'renderer', 'login.html'), { query });
}
function showApp() {
  licensed = true;
  if (win && !win.isDestroyed()) win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}
function stopWatch() {
  clearInterval(watchTimer); watchTimer = null;
  clearTimeout(expiryTimer); expiryTimer = null;
}
function startWatch() {
  stopWatch();
  watchTimer = setInterval(checkNow, VALIDATE_EVERY_MS);
  const exp = license.info().expiresAt;
  if (exp) {
    const ms = new Date(exp).getTime() - Date.now() + 5000;
    if (ms > 0 && ms < 2 ** 31 - 1) expiryTimer = setTimeout(checkNow, ms);
  }
}
async function checkNow() {
  const r = await license.validate();
  if (r.ok) { send('license', license.info()); return; }
  lockApp(r.error || 'Your license is no longer valid.');
}
// License lost: stop sending and go back to the login page. Chrome windows stay open.
function lockApp(reason) {
  stopWatch();
  if (engine) engine.stop().catch(() => {});
  if (engine && reason) engine.log(`License: ${reason}`, 'error');
  showLogin(reason ? { reason } : {});
}
function unlockSoon() {
  startWatch();
  setTimeout(showApp, 50); // after the IPC reply has been delivered
}
// Every bot action is refused unless the license is valid.
function handle(channel, fn) {
  ipcMain.handle(channel, (...a) => {
    if (!licensed) throw new Error('License required. Please log in.');
    return fn(...a);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: '#0a0c12',
    title: 'Joist Mailer',
    icon: path.join(__dirname, 'renderer', 'logo.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  showLogin({ mode: 'check' });
  win.on('closed', () => (win = null));
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

async function pickTextFile(title) {
  const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'Text', extensions: ['txt', 'csv'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return fs.readFileSync(r.filePaths[0], 'utf8');
}

app.whenReady().then(() => {
  const dir = app.getPath('userData');
  engine = new Engine(new Store(path.join(dir, 'data.json')), dir);
  engine.on('state', () => send('state', engine.snapshot()));
  engine.on('log', l => send('log', l));
  license = new License(dir, { safeStorage });

  // ---- license (allowed before login)
  ipcMain.handle('license:info', () => license.info());
  ipcMain.handle('license:check', async () => {
    const r = await license.validate();
    if (r.ok) unlockSoon();
    return r;
  });
  ipcMain.handle('license:activate', async (_e, { username, licenseKey } = {}) => {
    const r = await license.activate(username, licenseKey);
    if (r.ok) { engine.log(`License activated for ${r.username}.`, 'success'); unlockSoon(); }
    return r;
  });
  ipcMain.handle('license:logout', () => {
    license.logout();
    lockApp(null);
    return true;
  });

  handle('init', () => ({ state: engine.snapshot(), logs: engine.logs }));

  handle('settings:save', (_e, s) => engine.saveSettings(s));

  handle('accounts:add', (_e, text) => engine.addAccounts(text));
  handle('accounts:import', async () => {
    const t = await pickTextFile('credentials.txt (email:password)');
    return t == null ? null : engine.addAccounts(t);
  });
  // Open / Login only opens Chrome and logs in — it never starts sending (non-blocking)
  handle('accounts:open', (_e, id) => { engine.openAccount(id); return true; });
  handle('accounts:openAll', (_e, ids) => engine.openAll(ids));
  handle('accounts:close', (_e, id) => engine.closeAccount(id));
  handle('accounts:remove', (_e, id) => engine.removeAccount(id));

  handle('recipients:add', (_e, text) => engine.addRecipients(text));
  handle('recipients:import', async () => {
    const t = await pickTextFile('recipients.txt');
    return t == null ? null : engine.addRecipients(t);
  });
  handle('recipients:remove', (_e, emails) => engine.removeRecipients(emails));
  handle('recipients:clear', (_e, scope) => engine.clearRecipients(scope));

  handle('run:start', () => engine.start());
  handle('run:pause', () => engine.pause());
  handle('run:resume', () => engine.resume());
  handle('run:stop', () => engine.stop());
  handle('run:restart', () => engine.restart());

  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});

let quitting = false;
app.on('before-quit', async e => {
  if (quitting || !engine) return;
  e.preventDefault();
  quitting = true;
  await engine.shutdown();
  app.quit();
});

app.on('window-all-closed', () => app.quit());
