import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { XMLParser, XMLValidator } from "fast-xml-parser";

const registry = JSON.parse(readFileSync(new URL("../../packages/runtime/src/telemetry/metric-registry.v1.json", import.meta.url), "utf8"));
const prometheusRegistry = new Map();
for (const metric of registry.metrics) {
  const base = metric.name.replaceAll(".", "_") + ({ s: "_seconds", By: "_bytes" }[metric.unit] ?? "");
  const suffixes = { counter: ["_total"], histogram: ["_bucket", "_count", "_sum"], gauge: [""] };
  for (const suffix of suffixes[metric.instrument]) {
    prometheusRegistry.set(base + suffix, { attributes: metric.attributes, bucket: suffix === "_bucket" });
  }
}

export function validatePrometheusSeries(rows, version, canaries) {
  assert.ok(rows.length, "Expected Framekit series");
  const encoded = JSON.stringify(rows);
  for (const canary of canaries) assert.ok(!encoded.includes(canary), "Sensitive canary reached Prometheus");

  for (const { metric, value } of rows) {
    const rule = prometheusRegistry.get(metric.__name__);
    assert.ok(rule, "Prometheus contains an unknown metric");
    assert.ok(metric.job === "framekit-mcp" && metric.service_version === version, "Prometheus build identity mismatch");
    const expected = ["__name__", "job", "service_version", ...Object.keys(rule.attributes), ...(rule.bucket ? ["le"] : [])];
    assert.deepEqual(Object.keys(metric).sort(), expected.sort(), "Unexpected Prometheus labels");
    for (const [key, spec] of Object.entries(rule.attributes)) {
      assert.ok(spec.values.includes(metric[key]), `Invalid Prometheus ${key}`);
    }
    assert.ok(Number.isFinite(Number(value[1])) && Number(value[1]) >= 0, "Invalid Prometheus sample");
  }
}

const summaryFields = ["durationMs", "cpuMs", "peakRssKiB"];

export function compareSamples(baseline, candidate) {
  assert.ok(baseline.length >= 3 && baseline.length === candidate.length, "Expected at least three paired samples");
  return Object.fromEntries(summaryFields.map((field) => {
    const stats = (samples) => {
      const values = samples.map((sample) => sample[field]);
      assert.ok(values.every((value) => Number.isFinite(value) && value > 0), `Invalid sample for ${field}`);
      values.sort((left, right) => left - right);
      const midpoint = Math.floor(values.length / 2);
      const median = values.length % 2 ? values[midpoint] : (values[midpoint - 1] + values[midpoint]) / 2;
      return { median, p95: values[Math.ceil(values.length * 0.95) - 1] };
    };
    const before = stats(baseline);
    const after = stats(candidate);
    return [field, {
      baselineMedian: before.median, candidateMedian: after.median,
      medianDelta: after.median - before.median, baselineP95: before.p95, candidateP95: after.p95,
    }];
  }));
}

function timeInSeconds(value) {
  const parts = /^(\d+)(?:\/(\d+))?s$/.exec(value);
  return parts ? Number(parts[1]) / Number(parts[2] ?? 1) : NaN;
}

function verifyTone(pcm) {
  const rate = 16000;
  const sampleCount = pcm.length / 2;
  assert.equal(sampleCount, rate * 0.8, "Unexpected decoded audio sample count");
  let power = 0;
  let crossings = 0;
  let previous = 0;
  for (let offset = 0; offset < pcm.length; offset += 2) {
    const sample = pcm.readInt16LE(offset);
    power += (sample / 32768) ** 2;
    if (previous <= 0 && sample > 0) crossings++;
    previous = sample;
  }
  const rms = Math.sqrt(power / sampleCount);
  assert.ok(rms > 0.02, "Decoded audio is silent or too quiet");
  const frequency = crossings * rate / sampleCount;
  assert.ok(Math.abs(frequency - 440) <= 2, "Unexpected decoded audio frequency");
  return { audioFrequencyHz: frequency, audioRms: rms, decodedAudioSamples: sampleCount };
}

export function verifyArtifactFacts({ probe, rgb, pcm, xml, sourceUrl }) {
  const [video, audio] = ["video", "audio"].map((kind) => probe.streams.find((stream) => stream.codec_type === kind));
  assert.ok(video?.width === 320 && video.height === 180 && Number(video.nb_read_frames) === 30, "Unexpected decoded video format or frame count");
  const [numerator, denominator] = String(video.avg_frame_rate).split("/").map(Number);
  const frameRate = numerator / denominator;
  const videoDurationSeconds = Number(video.duration);
  assert.ok(frameRate === 30 && Math.abs(videoDurationSeconds - 1) < 1 / 60, "Unexpected decoded video timing");
  assert.ok(Math.abs(Number(audio?.duration) - 1) < 0.05, "Unexpected audio duration or missing audio");
  const tone = verifyTone(pcm);
  assert.ok(rgb[0] > 200 && rgb[1] < 30 && rgb[2] < 30, "Unexpected decoded color");
  assert.equal(XMLValidator.validate(xml), true, "Malformed FCPXML");
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" });
  const document = parser.parse(xml).fcpxml;
  const sequence = document?.library?.event?.project?.sequence;
  const clip = sequence?.spine?.["asset-clip"];
  const asset = [document?.resources?.asset].flat().find((item) => item?.id === clip?.ref);
  assert.ok(asset?.["media-rep"]?.src === sourceUrl && sourceUrl.startsWith("file:"), "Unexpected FCPXML source binding");
  assert.equal(timeInSeconds(sequence.duration), 1, "Unexpected FCPXML sequence duration");
  assert.equal(timeInSeconds(clip.duration), 1, "Unexpected FCPXML clip duration");
  return {
    frames: 30, width: 320, height: 180, frameRate, videoDurationSeconds, ...tone,
    audioDurationSeconds: Number(audio.duration), decodedRgb: Array.from(rgb),
    fcpxmlClipDurationSeconds: 1, sourceBindingVerified: true,
  };
}
