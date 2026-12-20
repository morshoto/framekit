import { resolve } from 'node:path';

// Node emits per-file summaries as well as the cumulative result. Emit one
// final JSON document, including after a watch session, so it stays parseable.
export default async function* summary(events) {
  const completions = [];
  let matchedTests = 0;
  let final;
  const timings = new Map();
  const slowest = [], skips = [], reproductions = [];
  for await (const { type, data } of events) {
    if (!data) continue; // Watch-mode restart notifications carry no payload.
    if (data.file && data.details?.type === 'test') {
      const path = resolve(data.file);
      const row = timings.get(path) ?? { file: path, elapsedMs: null, summedCaseMs: 0, skipped: 0 };
      // The process wrapper includes startup and teardown. Nested tests can overlap.
      const wrapper = data.nesting === 0 && typeof data.name === 'string'
        && resolve(data.name) === path;
      if (wrapper && type === 'test:complete' && Number.isFinite(data.details.duration_ms)) {
        row.elapsedMs = data.details.duration_ms;
      } else if (!wrapper && (type === 'test:pass' || type === 'test:fail')) {
        if (data.skip) row.skipped++;
        else row.summedCaseMs += data.details.duration_ms ?? 0;
      }
      timings.set(path, row);
    }
    if (type === 'test:summary' && data.file !== undefined) {
      matchedTests += data.counts.tests;
      completions.push({ file: data.file, success: data.success, counts: data.counts });
    }
    if (type === 'test:summary' && data.file === undefined) final = data;
    if ((type === 'test:pass' || type === 'test:fail') && data.details?.type === 'test' && !/\.test\.(ts|mjs)$/.test(data.name)) {
      const record = { name: data.name, file: data.file, duration_ms: data.details.duration_ms ?? 0 };
      if (data.skip) skips.push({ ...record, reason: typeof data.skip === 'string' ? data.skip : 'unspecified' });
      else {
        slowest.push(record);
        slowest.sort((a, b) => b.duration_ms - a.duration_ms || a.name.localeCompare(b.name));
        slowest.length = Math.min(slowest.length, 10);
      }
    }
    if (type === 'test:diagnostic' && /^(?:Replay:|\{"seed":)/.test(data.message)) reproductions.push(data.message);
  }
  if (final) yield JSON.stringify({ ...final, timings: [...timings.values()], matchedTests, completions, slowest, skips, reproductions }, null, 2) + '\n';
}
