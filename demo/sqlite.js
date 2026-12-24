/**
 * Stands in for @capacitor-community/sqlite in the demo: the part of it
 * db-native.js uses, on SQLite compiled for the browser (sql.js). The
 * database is kept in IndexedDB, so changes survive a reload.
 */
import initSqlJs from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';

const STORE = 'files';
const SAVE_MS = 400;

function _idb(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${name}_demo`, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function _file(name, mode, act) {
  const idb = await _idb(name);
  try {
    return await new Promise((resolve, reject) => {
      const tx = idb.transaction(STORE, mode);
      const req = act(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally { idb.close(); }
}

class Connection {
  constructor(name) { this.name = name; this.db = null; this.timer = null; }
  async open() {
    const SQL = await initSqlJs({ locateFile: () => wasmUrl });
    // A browser that refuses storage still gets a demo, gone on reload.
    const saved = await _file(this.name, 'readonly', s => s.get('db')).catch(() => null);
    this.db = new SQL.Database(saved || undefined);
    document.addEventListener('visibilitychange', () => { if (document.hidden && this.timer) this.save(); });
  }
  async save() {
    clearTimeout(this.timer);
    this.timer = null;
    const bytes = this.db.export();
    await _file(this.name, 'readwrite', s => s.put(bytes, 'db')).catch(e => console.warn('[demo] not saved:', e?.message));
  }
  _changed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), SAVE_MS);
  }
  async execute(sql) { this.db.exec(sql); this._changed(); }
  async run(sql, params = []) {
    if (params.length) this.db.run(sql, params.map(_param)); else this.db.run(sql);
    const changes = this.db.getRowsModified();
    const lastId = this.db.exec('SELECT last_insert_rowid()')[0].values[0][0];
    this._changed();
    return { changes: { changes, lastId } };
  }
  async executeSet(set) {
    // As the plugin runs it: all of it or nothing.
    this.db.exec('BEGIN');
    try {
      for (const { statement, values } of set) this.db.run(statement, (values || []).map(_param));
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this._changed();
    return { changes: {} };
  }
  async close() { if (this.timer) await this.save(); }
  async query(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params.map(_param));
      const values = [];
      while (stmt.step()) values.push(stmt.getAsObject());
      return { values };
    } finally { stmt.free(); }
  }
}
const _param = v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);

export const CapacitorSQLite = { async clearEncryptionSecret() {} };
export class SQLiteConnection {
  async checkConnectionsConsistency() { return { result: true }; }
  async closeConnection() {}
  async createConnection(name) { return new Connection(name); }
  async deleteDatabase(name) { await forgetDatabase(name); }
}

/** Forget the saved database (Reset). */
export const forgetDatabase = name => _file(name, 'readwrite', s => s.delete('db')).catch(() => {});
