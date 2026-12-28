import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { plan, sample, verify } from './verify.mjs';

const time = (value, timescale = 1) => ({ value: String(value), timescale: String(timescale) });
const projectId = 'first-edit';
const sequenceId = 'sequence';
const target = { projectId, sequenceId };
const input = await sample(fileURLToPath(new URL('sample.mp4', import.meta.url)));
const directory = await mkdtemp(join(process.cwd(), 'first-edit-'));
console.log('Directory:', directory);
const sourcePath = join(directory, 'sample.mp4');
await writeFile(sourcePath, input, { flag: 'wx' });
const server = fileURLToPath(new URL('../apps/mcp-server/src/main.js', import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath, args: [server],
  env: {
    PATH: process.env.PATH, FRAMEKIT_STATE_DIR: join(directory, 'state'),
    FRAMEKIT_EDITOR: 'final-cut-live', FRAMEKIT_FINAL_CUT_HEADLESS: '1',
    FRAMEKIT_FINAL_CUT_NATIVE_WRITES: '0', FRAMEKIT_AUTO_CONNECT: '0',
  },
});
const client = new Client({ name: 'first-edit', version: '1' });
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.find(item => item.type === 'text')?.text;
  if (result.isError || !text) throw new Error(name + ': ' + text);
  return JSON.parse(text);
}

async function edit() {
  const created = await call('headless.project.create', { timeline: {
    schemaVersion: 1, project: { id: projectId, name: 'First Edit' },
    sequence: { id: sequenceId, name: 'First Edit', durationTime: time(0), frameDuration: time(1, plan.fps),
      occurrences: [], storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
    resources: [], revision: { id: 'initial', sequence: 0, timestamp: new Date().toISOString() },
  } });
  const media = await call('headless.media.register', { projectId, sourcePath, expectedRevision: created.timeline.revision });
  if (media.resource.sourceDigest !== plan.sample.sha256) throw new Error('Registered source changed');
  const operations = plan.clips.map(clip => ({
    type: 'insert-occurrence', placement: 'append',
    occurrence: { id: clip.id, name: clip.id, mediaId: media.resource.id, role: 'video', track: 0,
      startTime: time(clip.offsetSeconds), sourceStartTime: time(clip.sourceSeconds), durationTime: time(clip.durationSeconds) },
  }));
  const preview = await call('headless.edit.approved-preview', {
    ...target, expectedRevision: media.project.timeline.revision, operations,
  });
  console.log('Review:', JSON.stringify(preview.after.timeline.sequence, null, 2));
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try {
    process.stdout.write('Apply this edit and write edit.mp4 and edit.fcpxml? Type yes: ');
    const line = await prompt[Symbol.asyncIterator]().next();
    answer = line.value;
  } finally { prompt.close(); }
  if (answer !== 'yes') return console.log('Declined');
  await sample(sourcePath);
  const committed = await call('headless.edit.approved-execute', {
    ...target, approved: true, previewToken: preview.previewToken,
  });
  const revision = { ...target, expectedRevision: committed.after.timeline.revision };
  const render = await call('headless.render', { ...revision, parameters: {
    outputPath: join(directory, 'edit.mp4'), format: 'mp4', width: plan.width, height: plan.height, frameRate: time(plan.fps),
  } });
  if (render.status !== 'passed' || render.outcome?.verification?.status !== 'passed') throw new Error('Render failed');
  const exported = await call('headless.fcpxml.export', {
    ...revision, outputPath: join(directory, 'edit.fcpxml'),
    target: { provider: 'final-cut', libraryUid: 'sample', eventUid: 'sample-event',
      projectUid: projectId, sequenceUid: sequenceId, materialization: 'versioned' },
  });
  if (!exported.artifact?.verified) throw new Error('Export failed');
  await verify(directory);
}

try {
  await client.connect(transport);
  await edit();
} finally {
  await client.close();
}
