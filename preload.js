'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const versions = new Map();
function readRecord(key) {
  const raw = ipcRenderer.sendSync('clinic-store-get', String(key));
  if (raw === null || raw === undefined) { versions.set(String(key), 0); return { value: null, version: 0 }; }
  const item = JSON.parse(raw);
  if (item && item.__error) throw new Error(item.__error);
  versions.set(String(key), Number(item.version || 0));
  return item;
}
function writeRecord(key, value) {
  const k = String(key);
  // Keys written by automatic page-exit backup may not have been read yet.
  // Read their current SQLite version first; assuming version 0 causes a false conflict.
  if (!versions.has(k)) readRecord(k);
  const r = ipcRenderer.sendSync('clinic-store-set', { key: k, value: String(value), expectedVersion: versions.get(k) });
  if (!r || !r.ok) throw new Error((r && r.error) || 'خطای ذخیره‌سازی');
  versions.set(k, Number(r.version || 0));
}
contextBridge.exposeInMainWorld('clinicStorage', {
  getRole: () => ipcRenderer.sendSync('clinic-role'),
  getItem: (key) => { const item = readRecord(key); return item.value === null ? null : String(item.value); },
  setItem: (key, value) => writeRecord(key, value),
  removeItem: (key) => writeRecord(key, 'null'),
  clear: () => { throw new Error('پاک‌کردن کامل پایگاه داده از این مسیر مجاز نیست.'); }
});
contextBridge.exposeInMainWorld('clinicAPI', {
  getDbInfo: () => ipcRenderer.invoke('clinic-db-info'),
  listMonths: () => ipcRenderer.invoke('clinic-month-list'),
  loadMonth: (fileName) => ipcRenderer.invoke('clinic-month-load', fileName),
  updateMonthRecord: (payload) => ipcRenderer.invoke('clinic-month-record-update', payload),
  chooseBackupFolder: () => ipcRenderer.invoke('clinic-choose-backup-folder'),
  chooseDatabaseFolder: () => ipcRenderer.invoke('clinic-choose-database-folder'),
  backupNow: () => ipcRenderer.invoke('clinic-backup-now'),
  restoreDb: () => ipcRenderer.invoke('clinic-restore-db'),
  savePdf: (payload) => ipcRenderer.invoke('clinic-save-pdf', payload),
  printDocument: (payload) => ipcRenderer.invoke('clinic-print-document', payload),
  restart: () => ipcRenderer.send('clinic-restart')
});
