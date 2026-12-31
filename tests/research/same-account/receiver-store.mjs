import { DatabaseSync } from 'node:sqlite';

// Synthetic receiver only. This assumes exclusive ownership of this store and
// mandatory mediation of every writer, neither of which is established in FCP.
export function makeReceiverStore(path, binding, { destination, revision, route }, ledgerPath) {
  // Model a separate failure domain. Ordinary local SQLite cannot guarantee
  // this assumption. A spend proves exclusion only, never successful delivery.
  function ledger(operation) {
    const db = new DatabaseSync(ledgerPath);
    try { return operation(db); } finally { db.close(); }
  }
  if (ledgerPath) ledger(db => {
    db.exec('CREATE TABLE grant_state (binding TEXT PRIMARY KEY, target TEXT, revision TEXT, state TEXT)');
    db.prepare("INSERT INTO grant_state VALUES (?, ?, ?, 'issued')").run(binding, destination, revision);
  });
  function retire(state) {
    return ledger(db => db.prepare(`
      UPDATE grant_state SET state = ?
      WHERE binding = ? AND target = ? AND revision = ? AND state = 'issued'
    `).run(state, binding, destination, revision).changes === 1);
  }
  function write(operation) {
    const db = new DatabaseSync(path);
    try { return operation(db); } finally { db.close(); }
  }
  write(db => {
    db.exec(`
      CREATE TABLE project (name TEXT PRIMARY KEY, revision TEXT NOT NULL);
      CREATE TABLE permit (binding TEXT PRIMARY KEY, target TEXT, revision TEXT);
      CREATE TABLE effect (kind TEXT, destination TEXT, revision TEXT);
    `);
    db.prepare("INSERT INTO project VALUES (?, 'original'), ('unrelated', 'original')").run(destination);
    // REPLACE can suppress the implicit delete trigger. Always record the insert.
    db.exec(`
      CREATE TRIGGER record_insert AFTER INSERT ON project BEGIN
        INSERT INTO effect VALUES (NULL, NEW.name, NEW.revision);
        DELETE FROM permit;
      END;
      CREATE TRIGGER record_delete AFTER DELETE ON project BEGIN
        INSERT INTO effect VALUES (NULL, OLD.name, NULL);
        DELETE FROM permit;
      END;
      CREATE TRIGGER record_update AFTER UPDATE ON project BEGIN
        INSERT INTO effect VALUES (NULL, NEW.name, NEW.revision);
        DELETE FROM permit;
      END;
    `);
    db.prepare('INSERT INTO permit VALUES (?, ?, ?)').run(binding, destination, revision);
  });
  let rejected = 0;
  return {
    revoke() {
      write(db => {
        db.exec('BEGIN IMMEDIATE');
        if (ledgerPath) retire('revoked');
        db.exec('DELETE FROM permit; COMMIT');
      });
    },
    // The triggers invalidate the permit on every project write, including outside
    // writes. Only the dispatch transaction can attribute its own new row.
    dispatch(token, target = destination) {
      write(db => {
        db.exec('BEGIN IMMEDIATE');
        // Serialize revoke and dispatch on the receiver, then durably spend
        // before the effect. Never undo a spend on error or lost response.
        if (ledgerPath && (token !== binding || target !== destination ||
          !db.prepare('SELECT 1 FROM permit WHERE binding = ? AND target = ? AND revision = ?')
            .get(binding, destination, revision) || !retire('spent'))) {
          rejected++;
          db.exec('ROLLBACK');
          return;
        }
        const result = db.prepare(`
          UPDATE project SET revision = (SELECT revision FROM permit)
          WHERE name = ? AND EXISTS (SELECT 1 FROM permit WHERE binding = ? AND target = project.name)
        `).run(target, token);
        if (result.changes) {
          db.prepare('UPDATE effect SET kind = ? WHERE rowid = (SELECT max(rowid) FROM effect)')
            .run(route === 'cli' ? 'create-library' : 'insert-selection');
        } else rejected++;
        db.exec('COMMIT');
      });
    },
    observe() {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const read = db.prepare('SELECT revision FROM project WHERE name = ?');
        const trace = db.prepare('SELECT * FROM effect ORDER BY rowid').all()
          .map(event => ({ ...event, origin: event.kind && event.destination === destination ? 'approved' : 'external' }));
        return {
          targetRevision: read.get(destination)?.revision ?? null, rejected, trace, prior: trace.filter(event => event.origin !== 'approved'),
          unrelatedIntact: read.get('unrelated')?.revision === 'original' &&
            trace.every(event => event.destination === destination),
        };
      } finally { db.close(); }
    },
  };
}
