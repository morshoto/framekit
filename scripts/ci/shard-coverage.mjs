import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { constants, createBrotliCompress, createBrotliDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { join, relative, resolve, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { coverageOwners } from './coverage-report.mjs';

const json = async file => JSON.parse(await readFile(file, 'utf8'));
const check = (condition, message) => { if (!condition) throw Error('COVERAGE_INVALID: ' + message); };
const whole = n => Number.isSafeInteger(n) && n > 0 && n <= 256;
const payload = 'raw-coverage.json.br';
const manifest = 'coverage-manifest.json';
// Repeated source maps and scripts can be several MiB apart in the JSONL.
// Use Brotli's 16 MiB window without rewriting or interning any V8 records.
const chunkSize = 256 * 1024;
const compression = { chunkSize, params: {
  [constants.BROTLI_PARAM_QUALITY]: 2,
  [constants.BROTLI_PARAM_LGWIN]: 24,
} };
const digest = async file => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};
const identity = async (dir, index, count, ctx) => {
  check(whole(index) && whole(count) && index <= count, 'shard coordinates');
  const metaPath = join(dir, 'all-metadata.json');
  const metadata = await json(metaPath);
  check(metadata.testedSha === ctx.sha && metadata.repositoryRoot === ctx.root &&
    metadata.nodeVersion === process.versions.node && Array.isArray(metadata.selectedFiles) &&
    metadata.selectedFiles.length > 0, 'test metadata');
  return { schema: 2, run: ctx.run, attempt: ctx.attempt, sha: ctx.sha, index, count,
    metadataDigest: await digest(metaPath), configDigest: await digest(join(ctx.root, '.c8rc.json')) };
};

function validateScripts(scripts) {
  check(scripts.every(script => typeof script?.url === 'string' && Array.isArray(script.functions) &&
    script.functions.every(fn => Array.isArray(fn?.ranges) && fn.ranges.length > 0)),
  'invalid V8 script');
}

function localPath(url, root) {
  if (!url.startsWith('file:') && !url.startsWith('/')) return '';
  return relative(root, url.startsWith('file:') ? fileURLToPath(url) : url).replaceAll('\\', '/');
}

// Keep original per-process script ranges and source maps. Only remove records
// outside c8's include globs before transfer. c8 still performs the sole merge,
// remapping, exclusions and --all accounting on the aggregate runner.
export async function pack(index, count, ctx) {
  const dir = join(ctx.artifacts, 'test-results'), raw = join(dir, 'v8');
  const id = await identity(dir, index, count, ctx);
  check(ctx.run && ctx.attempt, 'missing run identity');
  const { include, excludeAfterRemap } = await json(join(ctx.root, '.c8rc.json'));
  check(include?.length && !excludeAfterRemap, 'unsupported c8 configuration');
  const missing = new Set((await json(join(dir, 'all-metadata.json'))).selectedFiles);
  const paths = new Map();
  function included(url) {
    if (!paths.has(url)) {
      const file = localPath(url, ctx.root);
      paths.set(url, !!file && include.some(glob => matchesGlob(file, glob)));
    }
    return paths.get(url);
  }
  const files = (await readdir(raw)).sort();
  check(files.length > 0, 'empty V8 directory');
  let processes = 0, scripts = 0;
  const rawHash = createHash('sha256');
  async function* records() {
    for (const file of files) {
      const report = await json(join(raw, file));
      check(Array.isArray(report?.result), 'invalid V8 report ' + file);
      report.result = report.result.filter(script => {
        check(typeof script?.url === 'string', 'invalid V8 script URL');
        if (missing.size) missing.delete(localPath(script.url, ctx.root));
        return included(script.url);
      });
      if (!report.result.length) continue;
      validateScripts(report.result);
      if (report['source-map-cache']) {
        report['source-map-cache'] = Object.fromEntries(Object.entries(report['source-map-cache'])
          .filter(([url]) => included(url)));
      }
      processes++;
      scripts += report.result.length;
      const record = Buffer.from(JSON.stringify(report) + '\n');
      rawHash.update(record);
      yield record;
    }
  }
  const output = join(dir, payload);
  await pipeline(records(), createBrotliCompress(compression), createWriteStream(output));
  check(!missing.size, 'missing V8 test reports: ' + [...missing].join(', '));
  const meta = { id, files: files.length, processes, scripts, rawSha256: rawHash.digest('hex'), sha256: await digest(output) };
  await writeFile(join(dir, manifest), JSON.stringify(meta) + '\n');
  console.log('Coverage inputs:', meta.files, 'processes,', scripts, 'included scripts');
}

export async function unpackShard({ file, out, meta, write = writeFile }) {
  let processes = 0, scripts = 0;
  const rawHash = createHash('sha256');
  const batch = [];
  const limit = 16;
  await pipeline(createReadStream(file), createBrotliDecompress({ chunkSize }), async input => {
    input.on('data', chunk => rawHash.update(chunk));
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        const report = JSON.parse(line);
        check(Array.isArray(report?.result) && report.result.length, 'empty process');
        validateScripts(report.result);
        scripts += report.result.length;
        const target = join(out, 'shard-' + meta.id.index + '-' + processes++ + '.json');
        batch.push([target, line]);
        if (batch.length >= limit) {
          await Promise.all(batch.splice(0).map(([fileTarget, data]) => write(fileTarget, data, { flag: 'wx' })));
        }
      }
      if (batch.length) {
        await Promise.all(batch.splice(0).map(([fileTarget, data]) => write(fileTarget, data, { flag: 'wx' })));
      }
    } finally {
      lines.close();
    }
  });
  check(processes === meta.processes && scripts === meta.scripts && rawHash.digest('hex') === meta.rawSha256, 'incomplete shard ' + meta.id.index);
  return scripts;
}

if (!isMainThread && workerData?.kind === 'unpack-shard') {
  const scripts = await unpackShard(workerData);
  parentPort.postMessage({ scripts });
}

export async function merge(count, ctx) {
  check(whole(count), 'shard count');
  const dir = join(ctx.artifacts, 'shards'), out = join(ctx.artifacts, 'test-results/v8');
  const names = (await readdir(dir)).filter(name => name.startsWith('deterministic-shard-'));
  check(names.length === count, 'unexpected shard count');
  const verified = await Promise.all(Array.from({ length: count }, async (_, offset) => {
    const i = offset + 1;
    const name = 'deterministic-shard-' + ctx.run + '-' + ctx.attempt + '-' + i;
    check(names.includes(name), 'missing shard ' + i);
    const folder = join(dir, name), file = join(folder, payload);
    const meta = await json(join(folder, manifest));
    check(isDeepStrictEqual(meta.id, await identity(folder, i, count, ctx)) &&
      [meta.files, meta.processes, meta.scripts].every(n => Number.isSafeInteger(n) && n > 0) &&
      meta.files >= meta.processes && /^[a-f0-9]{64}$/.test(meta.rawSha256) && (await digest(file)) === meta.sha256, 'stale or corrupt shard ' + i);
    return { file, meta };
  }));
  await mkdir(join(ctx.artifacts, 'test-results'), { recursive: true });
  await mkdir(out); // refuse stale coverage from a previous run
  const counts = verified.length === 1
    ? [await unpackShard({ ...verified[0], out })]
    : await Promise.all(verified.map(item => new Promise((resolveWorker, rejectWorker) => {
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { kind: 'unpack-shard', ...item, out } });
      worker.once('message', msg => resolveWorker(msg.scripts));
      worker.once('error', rejectWorker);
      worker.once('exit', code => { if (code !== 0) rejectWorker(Error('COVERAGE_INVALID: worker exited with code ' + code)); });
    })));
  const total = counts.reduce((sum, n) => sum + n, 0);
  check(total > 0, 'no measured production scripts');
  console.log('Coverage merged:', count, 'shards,', total, 'included scripts');
}

// Invocation counts can change with concurrency. Compare every location and
// its covered/uncovered status as well as the seven package branch summaries.
export async function compare(reference, actual, ctx) {
  async function load(folder) {
    const summary = await json(join(folder, 'package-branches.json'));
    check(summary.testedSha === ctx.sha && isDeepStrictEqual(summary.packages?.map(p => p.owner), coverageOwners), 'reference SHA or package summary');
    const coverage = await json(join(folder, 'coverage-final.json'));
    check(Object.keys(coverage).length, 'missing file coverage');
    for (const record of Object.values(coverage)) {
      // V8 may attribute the same class span to either synthesized initializer
      // depending on process order. Preserve both full locations, the entry ID,
      // covered status and all user function names in the comparison.
      for (const fn of Object.values(record.fnMap ?? {})) {
        if (fn.name === '<instance_members_initializer>' && fn.loc?.start && fn.loc?.end) {
          fn.name = '<static_initializer>';
        }
      }
      for (const kind of ['s', 'f', 'b']) for (const [key, value] of Object.entries(record[kind])) {
        const covered = n => { check(Number.isSafeInteger(n) && n >= 0, 'invalid counter'); return n > 0; };
        record[kind][key] = Array.isArray(value) ? value.map(covered) : covered(value);
      }
    }
    return { packages: summary.packages, coverage };
  }
  const a = await load(reference), b = await load(actual);
  const keys = new Set([...Object.keys(a.coverage), ...Object.keys(b.coverage)]);
  const changed = [...keys].filter(file => !isDeepStrictEqual(a.coverage[file], b.coverage[file]));
  check(!changed.length && isDeepStrictEqual(a.packages, b.packages), 'coverage differs: ' + changed.join(', '));
  console.log('Coverage matches:', keys.size, 'files and', a.packages.length, 'packages at', ctx.sha);
}

if (isMainThread && process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const ctx = { root: process.cwd(), artifacts: resolve('artifacts'), run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT, sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() };
  const [, , action, arg, n] = process.argv;
  if (action === 'pack') await pack(Number(arg), Number(n), ctx);
  else if (action === 'merge') await merge(Number(arg), ctx);
  else if (action === 'compare') await compare(arg, join(ctx.artifacts, 'test-results/coverage'), ctx);
  else throw Error('Expected pack <index> <count>, merge <count>, or compare <reference-coverage-dir>');
}
