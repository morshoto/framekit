import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Regenerate the checked-in weights from a successful, complete Actions run.
// File names are data only. The reviewed inventory still controls selection.
export function calibrate(reports) {
  const { runId, attempt, testedSha, runner, nodeVersion } = reports[0];
  assert(/^\d+$/.test(runId) && /^\d+$/.test(attempt) && /^[a-f0-9]{40}$/.test(testedSha), 'missing timing provenance');
  const seen = new Set(), weights = {};
  for (const row of reports) {
    assert(row.phase === 'all' && row.runId === runId && row.attempt === attempt && row.testedSha === testedSha
      && row.runner.os === runner.os && row.runner.arch === runner.arch && row.nodeVersion === nodeVersion, 'mixed timing reports');
    for (const { file, elapsedMs } of row.files) {
      assert(/^(tests|packages|apps|adapters)\/.+\.test\.(ts|mjs)$/.test(file) && !seen.has(file), 'invalid or duplicate timing');
      seen.add(file);
      if (elapsedMs === null) continue;
      assert(Number.isFinite(elapsedMs) && elapsedMs > 0, 'invalid process duration');
      weights[file] = Math.ceil(elapsedMs);
    }
  }
  assert(Object.keys(weights).length, 'no process durations');
  return { runId, attempt, testedSha, os:runner.os, arch:runner.arch, nodeVersion,
    weights: Object.fromEntries(Object.keys(weights).sort().map(file => [file, weights[file]])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reports = await Promise.all(process.argv.slice(2).map(async path => JSON.parse(await readFile(path, 'utf8'))));
  console.log(JSON.stringify(calibrate(reports), null, 2));
}
