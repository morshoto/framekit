import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { XMLParser } from 'fast-xml-parser';

export const plan = JSON.parse(await readFile(new URL('manifest.json', import.meta.url), 'utf8'));
export async function sample(path) {
  const bytes = await readFile(path).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Missing sample.mp4. Reinstall Framekit.');
    throw error;
  });
  if (bytes.length !== plan.sample.bytes || createHash('sha256').update(bytes).digest('hex') !== plan.sample.sha256) {
    throw new Error('Sample size or SHA-256 mismatch. Reinstall Framekit.');
  }
  return bytes;
}

function checkRender(source, output) {
  const { width, height, fps, durationSeconds, audio } = plan;
  const { streams } = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_streams', '-of', 'json', output,
  ]));
  const video = streams.find(stream => stream.codec_type === 'video');
  const tracks = streams.filter(stream => stream.codec_type === 'audio');
  assert.ok(tracks.length === 1 && tracks[0].channels === 1, 'Expected a single mono audio layout');
  const [sound] = tracks;
  assert.equal(video.width, width);
  assert.equal(video.height, height);
  assert.equal(video.avg_frame_rate, fps + '/1');
  assert.equal(Number(video.duration), durationSeconds);
  assert.equal(Number(sound.sample_rate), audio.sampleRate);
  assert.equal(Number(sound.duration), durationSeconds);
  const decode = (file, args) => execFileSync('ffmpeg', [
    '-v', 'error', '-xerror', '-nostdin', '-i', file, ...args, '-',
  ], { maxBuffer: 4 * 1024 * 1024 });
  const pcm = decode(output, ['-map', '0:a:0', '-f', 's16le']);
  // AAC decoders can retain up to one trailing packet of padding.
  const samples = durationSeconds * audio.sampleRate;
  assert.ok(pcm.length / 2 >= samples && pcm.length / 2 < samples + 1024, 'Decoded audio duration');
  if (audio.silent) assert.ok(pcm.every(byte => byte === 0), 'Expected silence');

  const gray = ['-map', '0:v:0', '-pix_fmt', 'gray', '-f', 'rawvideo'];
  const original = decode(source, gray);
  const rendered = decode(output, gray);
  const pixels = width * height;
  assert.equal(rendered.length, durationSeconds * fps * pixels);
  for (const clip of plan.clips) {
    for (let frame = 0; frame < clip.durationSeconds * fps; frame++) {
      const from = (clip.sourceSeconds * fps + frame) * pixels;
      const to = (clip.offsetSeconds * fps + frame) * pixels;
      let error = 0;
      for (let i = 0; i < pixels; i++) error += Math.abs(original[from + i] - rendered[to + i]);
      // Allow lossy re-encoding while rejecting the original, unswapped halves.
      assert.ok(error / pixels < 0.5, 'Unexpected frame order or content at frame ' + to / pixels);
    }
  }
}

export async function verify(directory) {
  const source = join(directory, 'sample.mp4');
  await sample(source);
  const xml = await readFile(join(directory, 'edit.fcpxml'), 'utf8');
  const { resources, library } = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(xml).fcpxml;
  const sequence = library.event.project.sequence;
  assert.equal(resources.asset['media-rep'].src, pathToFileURL(source).href, 'XML source');
  assert.equal(sequence.duration, plan.durationSeconds + 's');
  assert.ok(resources.asset.id);
  for (const ref of [sequence.format, resources.asset.format]) {
    assert.ok(resources.format.some(format => format.id === ref && format.frameDuration === '1/' + plan.fps + 's'));
  }
  const clips = sequence.spine['asset-clip'];
  assert.equal(clips.length, plan.clips.length);
  for (const [i, clip] of clips.entries()) {
    assert.equal(clip.ref, resources.asset.id);
    const expected = plan.clips[i];
    assert.equal(clip.start, expected.sourceSeconds + 's');
    assert.equal(clip.offset, expected.offsetSeconds + 's');
    assert.equal(clip.duration, expected.durationSeconds + 's');
  }
  checkRender(source, join(directory, 'edit.mp4'));
  console.log('Verified decoded video, audio and FCPXML');
}

if (process.argv[1] && pathToFileURL(await realpath(process.argv[1])).href === import.meta.url) {
  await verify(resolve(process.argv[2]));
}
