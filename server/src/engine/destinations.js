// The owner's own handle each message was sent from or received at, read from the Messages store itself (issue 554).
// imsg does not pass message.destination_caller_id on, and a gateway answering for the owner needs it to tell the owner's
// conversation with themselves from any other. This module reads it, read-only, for the rows a page or a live message
// names, the way services.js reads message.service. The value is a handle, so it is message data and never logged.
import { DatabaseSync } from 'node:sqlite';

/**
 * The reader opens the store lazily, read-only, and keeps the connection; close() lets it go.
 * @param {{ dbPath: string, open?: (file: string) => any }} options
 */
export function createDestinationReader({ dbPath, open = (file) => new DatabaseSync(file, { readOnly: true }) }) {
  let db = null;
  let columns = null;
  const conn = () => {
    if (!db) db = open(dbPath);
    if (!columns) columns = new Set(db.prepare("SELECT name FROM pragma_table_info('message')").all().map((r) => r.name));
    return db;
  };
  return {
    // Of these message guids, each one's destination as Messages recorded it (a phone number or an Apple ID). A row
    // with none, or a store without the column, names none.
    among(guids) {
      const list = [...new Set((guids || []).map(String))].filter(Boolean);
      const found = new Map();
      if (!list.length || !conn() || !columns.has('destination_caller_id')) return found;
      const rows = conn().prepare('SELECT m.guid AS guid, m.destination_caller_id AS destination FROM message m WHERE m.guid IN (' + list.map(() => '?').join(',') + ')').all(...list);
      for (const r of rows) if (typeof r.destination === 'string' && r.destination) found.set(String(r.guid), r.destination);
      return found;
    },
    // For a test: the open connection, to show it is read-only.
    connection() {
      return conn();
    },
    close() {
      try { db?.close(); } catch { /* already closed */ }
      db = null;
      columns = null;
    },
  };
}
