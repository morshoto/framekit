import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { FfmpegActivityAnalyzer } from "../../../adapters/headless/typescript/src/ffmpeg-activity.js";
import { activityDigest } from "@framekit/runtime";

const exec = promisify(execFile);

test("source activity intersects repeated frames with quiet audio and binds the entire observation", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-activity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const analyzer = new FfmpegActivityAnalyzer();
  const create = async (name: string, sound: boolean) => {
    const source = join(directory, name + ".mp4");
    await exec(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "testsrc2=s=160x90:r=24:d=2,tpad=start_mode=clone:start_duration=1:stop_mode=clone:stop_duration=1",
      ...(sound ? ["-f", "lavfi", "-i", "aevalsrc=if(between(t\\,1.5\\,3.5)\\,0.2*sin(880*PI*t)\\,0):s=48000:d=4"] : []),
      "-threads", "1", source]);
    return { mediaId: "m", source, duration: 4, mediaKind: "video" as const,
      sourceDigest: createHash("sha256").update(await readFile(source)).digest("hex") };
  };
  const media = await create("activity", true);
  const result = await analyzer.analyze(media);
  assert.equal(result.digest, activityDigest(result));
  assert.notEqual(result.digest, activityDigest({ ...result, frozenQuiet: [] }));
  assert.notEqual(result.digest, activityDigest({ ...result, provider: { ...result.provider, version: "other" } }));
  assert.deepEqual(result.coverage.durationTime, { value: "96", timescale: "24" });
  assert.equal(result.frozenQuiet.length, 2);
  assert.equal(result.quiet.length, 2);
  assert.notEqual(result.digest, activityDigest({ ...result, quiet: [] }));
  assert.ok(Math.abs(result.quiet[0]!.end - 1.5) <= .05);
  assert.ok(Math.abs(result.quiet[1]!.start - 3.5) <= .05);
  const [before, after] = result.frozenQuiet;
  assert.equal(before!.start, 0);
  assert.ok(Math.abs(before!.end - 1) <= .05);
  assert.ok(Math.abs(after!.start - 3.5) <= .05);
  assert.equal(after!.end, 4);
  assert.deepEqual(await analyzer.analyze(media), result);
  await assert.rejects(analyzer.analyze(await create("silent", false)), /ACTIVITY_UNAVAILABLE/);
  await assert.rejects(analyzer.analyze({ ...media, duration: 61 }), /ACTIVITY_UNAVAILABLE/);
  await assert.rejects(analyzer.analyze(media, AbortSignal.abort()), /abort/i);
  // Repeated pairs are common in converted frame rates. Never bridge AABBCC into one freeze.
  const doubled = join(directory, "doubled.mp4");
  await exec(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "testsrc2=s=160x90:r=12:d=2,fps=24", "-f", "lavfi", "-i", "anullsrc=r=48000:d=2", "-crf", "0", "-threads", "1", doubled]);
  const moving = await analyzer.analyze({ ...media, source: doubled, duration: 2,
    sourceDigest: createHash("sha256").update(await readFile(doubled)).digest("hex") });
  assert.deepEqual(moving.frozenQuiet, []);
  assert.deepEqual(moving.quiet.map(item => [item.start, item.end]), [[0, 2]]);
  await writeFile(media.source, "changed");
  await assert.rejects(analyzer.analyze(media), /digest/);
});
