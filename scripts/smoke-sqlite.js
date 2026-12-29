'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

(async () => {
  let exitCode = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-sqlite-smoke-'));
  const sourcePath = path.join(dir, 'source.db');
  const backupPath = path.join(dir, 'backup.db');
  let db;
  try {
    db = new Database(sourcePath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO smoke(value) VALUES (?)').run('SQLite native binding OK');
    if (db.prepare('SELECT value FROM smoke WHERE id=1').get()?.value !== 'SQLite native binding OK') {
      throw new Error('SQLite read/write smoke test failed.');
    }
    await db.backup(backupPath);
    const check = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      if (check.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('SQLite backup integrity check failed.');
      if (check.prepare('SELECT COUNT(*) AS n FROM smoke').get().n !== 1) throw new Error('SQLite backup data verification failed.');
    } finally { check.close(); }
    console.log('SQLite native module, WAL write, transaction read, backup and integrity checks: OK');
  } catch (error) {
    console.error(error);
    exitCode = 1;
  } finally {
    if (db) db.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    // Electron keeps its event loop alive after the test; terminate only after all DB handles are closed.
    process.exit(exitCode);
  }
})();
