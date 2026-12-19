'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Dropped File objects no longer expose .path; resolve it here.
contextBridge.exposeInMainWorld('rdFilePath', (file) => {
  try { return webUtils.getPathForFile(file); } catch { return ''; }
});

const INVOKE = new Set([
  'app:state', 'config:get', 'config:set', 'ice:get', 'password:regenerate', 'unattended:set', 'signal:reconnect',
  'auth:challenge', 'auth:respond', 'auth:verify', 'session:open', 'session:init', 'session:active',
  'window:fullscreen', 'window:close', 'window:attention', 'window:title', 'notify',
  'displays:list', 'capture:prepare', 'input:warmup', 'clipboard:read', 'clipboard:write',
  'file:pick', 'file:stat', 'file:open', 'file:read', 'file:close', 'file:recv-start', 'file:recv-end',
  'fs:list', 'downloads:open', 'shell:show', 'sysinfo:get', 'record:save',
  'contacts:save', 'contacts:delete', 'history:add', 'history:clear',
]);
const SEND = new Set(['signal:send', 'presence:query', 'input:event', 'input:combo', 'input:release-all', 'file:recv-chunk', 'log']);
const ON = new Set(['state', 'signal:message', 'presence', 'history:changed']);

contextBridge.exposeInMainWorld('rd', {
  invoke: (ch, ...args) => {
    if (!INVOKE.has(ch)) return Promise.reject(new Error(`blocked channel ${ch}`));
    return ipcRenderer.invoke(ch, ...args);
  },
  send: (ch, ...args) => { if (SEND.has(ch)) ipcRenderer.send(ch, ...args); },
  on: (ch, fn) => {
    if (!ON.has(ch)) return () => {};
    const h = (e, ...args) => fn(...args);
    ipcRenderer.on(ch, h);
    return () => ipcRenderer.removeListener(ch, h);
  },
});
