// Offline experiment only. No command execution, input paths or editor handles.
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { XMLParser } from 'fast-xml-parser';

const hash = value => createHash('sha256').update(value).digest('hex');
const helpSha256 = 'a9c8b40c34948644fa0845ee415d89ddf05ebe0a3d09fc6e1adb049e766d7568';
export const profiles = {
  installed: { edition: 'Final Cut Pro', version: '10.7.1', build: '410082', available: false },
  published: { edition: 'Final Cut Pro', version: '13.0.1', build: null, compatible: false },
  reported: { edition: 'Final Cut Pro', version: '13.0', build: '460023', catalog: 1220,
    available: true, compatible: true, helpSha256 },
};
for (const profile of Object.values(profiles)) Object.freeze(profile);
Object.freeze(profiles);

export function classify(profile) {
  if (profile?.available === false) return 'unavailable';
  if (profile?.compatible === false) return 'incompatible';
  return Object.entries(profiles.reported).every(([key, value]) => profile?.[key] === value)
    ? 'simulation-only' : 'unknown';
}

const sourceDigest = hash('toy-source-S');
const cut = {
  destination: 'file:///fixtures/Review.fcpbundle', event: 'Research', project: 'P',
  width: 1920, height: 1080, fps: 24, frames: 680, audio: false,
  source: 'file:///fixtures/toy-source-S.mov',
  occurrences: Array.from({ length: 9 }, (_, i) => {
    const end = Math.min(680, (i + 1) * 80);
    return { project: 'P', occurrenceId: 'o' + (i + 1), sourceDigest,
      source: [96 * i, 96 * i + end - 80 * i], timeline: [80 * i, end] };
  }),
};
for (const row of cut.occurrences) {
  Object.freeze(row.source);
  Object.freeze(row.timeline);
  Object.freeze(row);
}
Object.freeze(cut.occurrences);
export const manifest = Object.freeze({ ...cut, revision: hash(JSON.stringify(cut)) });

// Narrow parity check for the independently authored, fixed XML fixture only.
function matches(xml) {
  const { resources, library, version } = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(xml).fcpxml;
  const { format, asset } = resources;
  const project = library.event.project;
  const sequence = project.sequence;
  const clips = sequence.spine['asset-clip'];
  const time = frame => frame + '/24s';
  return version === '1.15' && library.location === cut.destination && library.event.name === cut.event
    && project.name === cut.project && sequence.duration === time(cut.frames)
    && sequence.format === format.id && format.frameDuration === time(1)
    && format.width === String(cut.width) && format.height === String(cut.height)
    && asset['media-rep'].kind === 'original-media' && asset['media-rep'].src === cut.source
    && !asset.hasAudio && clips.length === cut.occurrences.length
    && clips.every((clip, i) => {
      const { source, timeline, occurrenceId } = cut.occurrences[i];
      return clip.name === occurrenceId && clip.ref === asset.id && clip.start === time(source[0])
        && clip.offset === time(timeline[0]) && clip.duration === time(timeline[1] - timeline[0]);
    });
}

const output = 'export.fcpxml';
const overrides = {
  clean: {}, invalid: { validate: { exit: 1, json: { valid: false, errors: ['DTD'] } } },
  malformed: { validate: { stdout: '{' } },
  occupied: { existing: 'directory' }, alias: { existing: 'symlink' }, race: { competitor: true },
  locked: { blocked: 'lock' }, 'gui-open': { blocked: 'gui-owner' }, upgrade: { blocked: 'upgrade' },
  'missing-media': { media: false }, warning: { import: { json: { warnings: ['synthetic warning'] } } },
  interrupted: { import: { exit: null, signal: 'SIGTERM', stdout: '' } },
  permission: { import: { exit: 1, stderr: 'Library permissions error', stdout: '' } },
  'lost-export': { export: { json: { path: 'other.fcpxml' } } },
  drift: { replace: ['768/24s', '769/24s'] }, 'wrong-project': { replace: ['name="P"', 'name="Other"'] },
  unreleased: { released: false },
};
export const scenarios = Object.freeze(Object.keys(overrides));

// Keep exit, signal, raw output and interpreted stage separate for recovery replay.
function processEvent(stage, command, json, override) {
  const event = { stage, command, exit: 0, signal: null, stderr: '', ...override };
  event.stdout ??= JSON.stringify(event.json ?? json);
  delete event.json;
  return event;
}

async function replay(root, input, run) {
  const stop = reason => ({ ...run, reason });
  const confirm = stage => { run.lastConfirmed = stage; };
  const emit = event => {
    run.events.push(event);
    try { return JSON.parse(event.stdout); } catch { return null; }
  };
  const validation = processEvent('validate', 'xml validate', { valid: true, version: '1.15', errors: [] }, input.validate);
  const valid = emit(validation);
  if (validation.exit !== 0 || valid?.valid === false) return stop('invalid-xml');
  if (valid?.valid !== true || valid.version !== '1.15' || valid.errors?.length !== 0) return stop('invalid-response');
  confirm('validate');

  const path = join(root, 'Review.fcpbundle');
  const prior = join(root, 'prior');
  const guard = reason => {
    run.events.push({ stage: 'import', command: 'guard', dispatched: false, reason });
    return stop(reason);
  };
  if (input.blocked) return guard(input.blocked);
  if (input.media === false) return guard('missing-media');
  if (input.existing === 'symlink') {
    await mkdir(prior);
    await symlink(prior, path);
  } else if (input.existing) await mkdir(path);
  const sentinel = join(input.existing === 'symlink' ? prior : path, 'owner');
  if (input.existing) await writeFile(sentinel, 'other', { flag: 'wx' });
  let existing;
  try { existing = await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (input.competitor) {
    // Deterministically insert the competing creator after the absence check.
    await mkdir(path);
    await writeFile(sentinel, 'other', { flag: 'wx' });
  }
  try {
    // Exclusive directory creation models the required provider guarantee.
    // It is not evidence that fcptool implements it.
    await mkdir(path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    run.priorPreserved = await readFile(sentinel, 'utf8') === 'other';
    return guard(existing?.isSymbolicLink() ? 'alias' : 'occupied');
  }

  run.ownership = 'simulated-cli';
  const imported = processEvent('import', 'xml import --new', { warnings: [] }, input.import);
  const receipt = emit(imported);
  if (imported.signal || imported.exit !== 0 || !Array.isArray(receipt?.warnings)) {
    run.ownership = 'unknown';
    return stop(imported.signal ? 'unknown-outcome' : 'process-error');
  }
  run.warnings = receipt.warnings;
  if (run.warnings.length) return stop('warning');
  confirm('import');

  const exported = processEvent('export', 'xml export', { path: output }, input.export);
  const response = emit(exported);
  if (exported.exit !== 0 || response?.path !== output) return stop('wrong-output');
  confirm('export');
  const fixture = await readFile(new URL('./silent-680.fcpxml', import.meta.url), 'utf8');
  const xml = input.replace ? fixture.replace(...input.replace) : fixture;
  await writeFile(join(root, output), xml, { flag: 'wx' });
  const observed = await readFile(join(root, output), 'utf8');
  run.evidence.push({ fixture: 'silent-680.fcpxml', change: input.replace ?? null, sha256: hash(observed) });
  run.contents = matches(observed) ? 'fixture-match' : 'mismatch';
  run.events.push({ stage: 'compare', result: run.contents });
  if (run.contents !== 'fixture-match') return stop('mismatch');
  confirm('compare');
  run.ownership = input.released === false ? 'unknown' : 'released';
  run.events.push({ stage: 'release', ownership: run.ownership });
  if (run.ownership !== 'released') return stop('ownership-unknown');
  run.events.push({ stage: 'open', command: 'simulated open request' });
  confirm('open-requested');
  return run;
}

export async function exercise(scenario, profile = profiles.reported) {
  if (!Object.hasOwn(overrides, scenario)) throw new Error('unknown scenario');
  const qualification = classify(profile);
  const job = 'toy-' + scenario;
  const run = { scenario, route: 'fcptool-simulation', native: false, qualification,
    build: profile?.build ?? null, job, attempt: job + '-1', revision: manifest.revision,
    target: cut.destination, lastConfirmed: null, contents: 'unknown', activeProject: 'unknown',
    ownership: 'none', warnings: [], events: [], evidence: [],
    unknowns: ['native contents', 'active project', 'editability', 'terminality', 'late effects'] };
  if (qualification !== 'simulation-only') return { ...run, reason: qualification };
  const root = await mkdtemp(join(tmpdir(), 'framekit-901-'));
  run.evidence.push({ fixture: 'fcptool-help-raw.txt', sha256: helpSha256 });
  try { return await replay(root, structuredClone(overrides[scenario]), run); }
  finally { await rm(root, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const versions = Object.values(profiles).map(profile => ({ ...profile, qualification: classify(profile) }));
  const trials = await Promise.all(scenarios.map(name => exercise(name)));
  console.log(JSON.stringify({ versions, manifest, trials }, null, 2));
}
