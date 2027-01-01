/**
 * relock-stored.js: stored values that an old secret locked get the current
 * one.
 *
 * A server that ran without a JWT_SECRET of its own (or on a placeholder
 * from the docs) locked its stored keys and tokens with a value anyone can
 * read, so a copy of its database or a backup gave them away. They still
 * open (lib/token-crypto.js), and this locks each of them again with the
 * server's current secret: once at start, and after a backup is restored.
 *
 * It looks at every text column of every table (never a key column), so a
 * new place that stores a locked value is covered without being listed
 * here. Settings keep theirs as a JSON string, so that form is handled too.
 * Nothing is done while the only secret is one made for this run: the
 * values would not open again after a restart.
 */
import { relock, keyLasts } from './token-crypto.js';

const _id = (name) => `"${String(name).replace(/"/g, '""')}"`;
const _textual = (col) => !col.pk && (!col.type || /CHAR|CLOB|TEXT/i.test(col.type));

/** Returns how many values were locked again. */
export function relockStored(db) {
  if (!keyLasts()) return 0;
  let done = 0;
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all();
  for (const { name } of tables) {
    let cols, rows;
    try {
      cols = db.prepare(`PRAGMA table_info(${_id(name)})`).all().filter(_textual).map((c) => c.name);
      if (!cols.length) continue;
      const where = cols.map((c) => `${_id(c)} LIKE 'enc:v1:%' OR ${_id(c)} LIKE '"enc:v1:%'`).join(' OR ');
      rows = db.prepare(`SELECT rowid AS _rid, ${cols.map(_id).join(', ')} FROM ${_id(name)} WHERE ${where}`).all();
    } catch { continue; } // no rowid, or a virtual table
    for (const row of rows) {
      for (const col of cols) {
        const v = row[col];
        if (typeof v !== 'string') continue;
        let next = null;
        if (v.startsWith('"')) {
          let inner;
          try { inner = JSON.parse(v); } catch { continue; }
          const again = relock(inner);
          if (again) next = JSON.stringify(again);
        } else {
          next = relock(v);
        }
        if (!next) continue;
        // Only if it still holds what was read; one row that can't be
        // written doesn't stop the rest.
        try {
          done += db.prepare(`UPDATE ${_id(name)} SET ${_id(col)} = ? WHERE rowid = ? AND ${_id(col)} = ?`).run(next, row._rid, v).changes;
        } catch { /* left as it was: it still opens */ }
      }
    }
  }
  if (done) console.log(`[security] ${done} stored key(s) or token(s) were locked with a public value; they are now locked with this server's own secret`);
  return done;
}
