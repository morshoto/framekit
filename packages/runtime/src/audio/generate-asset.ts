import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface NarrationRequest {
  kind: "narration";
  text: string;
  wordsPerMinute: number;
}

export interface NarrationProvider {
  identity: { provider: string; version: string; license: string; voice?: string };
  /** Return mono signed PCM at 48 kHz. Throw on cancellation or incomplete synthesis. */
  synthesize(request: NarrationRequest, signal?: AbortSignal): Promise<Int16Array>;
}

const rate = 48000;
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export function starterChime() {
  return Int16Array.from({ length: rate / 2 }, (_, i) => {
    const t = i / rate;
    const envelope = Math.min(1, t / 0.005) * Math.exp(-10 * t) * Math.min(1, (0.5 - t) / 0.02);
    return Math.round(7000 * envelope * (Math.sin(2 * Math.PI * 1320 * t) + 0.55 * Math.sin(2 * Math.PI * 1980 * t)));
  });
}

function pcmWave(samples: Int16Array) {
  if (!(samples instanceof Int16Array) || samples.length < rate / 20 || samples.length > rate * 60
    || !samples.some(value => Math.abs(value) > 100)) throw new Error("GENERATED_AUDIO_INVALID: silent or out of bounds");
  const bytes = Buffer.alloc(44 + samples.byteLength);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(samples.byteLength, 40);
  for (let i = 0; i < samples.length; i++) bytes.writeInt16LE(samples[i]!, 44 + i * 2);
  return bytes;
}

/** Publish only complete WAV/provenance pairs. Registration is a separate explicit operation. */
export async function generateAudioAsset(directory: string, request: NarrationRequest | { kind: "chime" },
  provider?: NarrationProvider, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let samples: Int16Array;
  if (request.kind === "narration") {
    if (!provider) throw new Error("NARRATION_UNAVAILABLE: configure a local synthesis provider");
    if (!request.text.trim() || request.text.length > 600 || !Number.isInteger(request.wordsPerMinute)
      || request.wordsPerMinute < 100 || request.wordsPerMinute > 250) throw new Error("NARRATION_INVALID: text or rate");
    samples = await provider.synthesize(structuredClone(request), signal);
  } else samples = starterChime();
  signal?.throwIfAborted();
  const bytes = pcmWave(samples);
  const provenance = { schemaVersion: 1, kind: request.kind, sampleRate: rate, durationSeconds: samples.length / rate,
    outputDigest: sha(bytes), ...(request.kind === "narration" ? {
      textDigest: sha(request.text), wordsPerMinute: request.wordsPerMinute, provider: provider!.identity,
    } : { provider: { provider: "framekit.chime", version: "1", license: "Procedural two-tone synthesis, no sampled recording" } }) };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(directory, ".generating-"));
  const published = join(directory, randomUUID());
  try {
    await writeFile(join(temporary, "audio.wav"), bytes, { flag: "wx", mode: 0o600, signal });
    await writeFile(join(temporary, "provenance.json"), JSON.stringify(provenance), { flag: "wx", mode: 0o600, signal });
    signal?.throwIfAborted();
    await rename(temporary, published);
    if (signal?.aborted) {
      await rm(published, { recursive: true, force: true });
      signal.throwIfAborted();
    }
    return { ...provenance, sourcePath: join(published, "audio.wav"), registered: false };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
