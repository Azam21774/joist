'use strict';
const $ = s => document.querySelector(s);
const q = new URLSearchParams(location.search);

function showErr(msg) {
  const e = $('#err');
  e.textContent = msg || '';
  e.classList.toggle('hide', !msg);
}
function busy(on, label) {
  $('#go').disabled = on;
  $('#go').textContent = label || 'Log in';
  $('#username').disabled = $('#key').disabled = on;
}

$('#key').addEventListener('input', e => {
  const pos = e.target.selectionStart;
  e.target.value = e.target.value.toUpperCase();
  e.target.setSelectionRange(pos, pos);
});

$('#copyDev').onclick = async () => {
  try { await navigator.clipboard.writeText($('#dev').textContent); $('#copyDev').textContent = 'copied'; } catch {}
  setTimeout(() => ($('#copyDev').textContent = 'copy'), 1500);
};

$('#form').onsubmit = async e => {
  e.preventDefault();
  const username = $('#username').value.trim();
  const key = $('#key').value.trim();
  if (!username) { showErr('Enter your username.'); $('#username').focus(); return; }
  if (!key) { showErr('Enter your license key.'); $('#key').focus(); return; }
  showErr('');
  busy(true, 'Logging in…');
  const r = await window.api.license.activate(username, key).catch(err => ({ ok: false, error: err.message }));
  if (r.ok) { busy(true, 'Opening…'); return; } // the app opens automatically
  busy(false);
  showErr(r.error || 'Login failed.');
};

(async () => {
  const info = await window.api.license.info();
  $('#dev').textContent = info.deviceId;
  if (info.username) $('#username').value = info.username;

  if (q.get('mode') === 'check' && info.loggedIn) {
    $('#form').classList.add('hide');
    $('#checking').classList.remove('hide');
    const r = await window.api.license.check().catch(err => ({ ok: false, error: err.message }));
    if (r.ok) return; // the app opens automatically
    $('#checking').classList.add('hide');
    $('#form').classList.remove('hide');
    showErr(r.error || '');
  } else if (q.get('reason')) {
    showErr(q.get('reason'));
  }
  (info.username ? $('#key') : $('#username')).focus();
})();
