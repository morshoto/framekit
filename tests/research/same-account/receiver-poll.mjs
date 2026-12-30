import { DatabaseSync } from 'node:sqlite';

// Read only the synthetic receiver. The harness supplies correlation, never
// the observed project values. One statement gives a consistent snapshot.
// The log can roll back with the store and cannot prove writer exclusion.
export function pollReceiver(path, job, sample) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare(`
      SELECT name AS destination, revision,
        (SELECT revision FROM project WHERE name = 'unrelated') AS unrelated,
        (SELECT count(*) FROM effect) AS writes
      FROM (SELECT 1) LEFT JOIN project ON name = ?
    `).get(job.destination);
    return { route: 'synthetic-witness', operation: job.job, attempt: job.attempt, sample,
      ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) };
  } finally { db.close(); }
}
