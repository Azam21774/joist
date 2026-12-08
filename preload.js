'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const inv = (ch, ...a) => ipcRenderer.invoke(ch, ...a);
const on = ch => cb => {
  const h = (_e, p) => cb(p);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('api', {
  init: () => inv('init'),
  onState: on('state'),
  onLog: on('log'),
  onLicense: on('license'),
  license: {
    info: () => inv('license:info'),
    check: () => inv('license:check'),
    activate: (username, licenseKey) => inv('license:activate', { username, licenseKey }),
    logout: () => inv('license:logout')
  },
  saveSettings: s => inv('settings:save', s),
  accounts: {
    add: t => inv('accounts:add', t),
    import: () => inv('accounts:import'),
    open: id => inv('accounts:open', id),
    openAll: ids => inv('accounts:openAll', ids),
    close: id => inv('accounts:close', id),
    remove: id => inv('accounts:remove', id)
  },
  recipients: {
    add: t => inv('recipients:add', t),
    import: () => inv('recipients:import'),
    remove: emails => inv('recipients:remove', emails),
    clear: scope => inv('recipients:clear', scope)
  },
  run: {
    start: () => inv('run:start'),
    pause: () => inv('run:pause'),
    resume: () => inv('run:resume'),
    stop: () => inv('run:stop'),
    restart: () => inv('run:restart')
  }
});
