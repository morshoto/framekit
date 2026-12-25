import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { XMLParser, XMLValidator } from "fast-xml-parser";

// Brewing Coffee by Shokuiku Cuisine (CC BY 3.0), silent Moka transcode.
// Source in-point and duration in 24 fps frames, in editorial order.
const shots = [
  [432, 48], [768, 48], [984, 36], [1248, 36], [3288, 48], [3600, 36],
  [3768, 48], [4200, 84], [5040, 60], [6312, 144], [6978, 48],
] as const;
const sourceDigest = "cefa29886012fa8307d9d8d0923f91292ff63f1429318c3853f58ac0a48622e2";

export async function verifyFirstLightSource(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== sourceDigest) throw new Error("FIRST_LIGHT_SOURCE");
  return sourceDigest;
}

function check(value: unknown, field: string): asserts value {
  if (!value) throw new Error("FIRST_LIGHT_MISMATCH: " + field);
}

function atFrame(time: string, frame: number) {
  const parts = /^(\d+)(?:\/(\d+))?s$/.exec(time);
  return parts && BigInt(parts[2] ?? 1) > 0n
    && BigInt(parts[1]) * 24n === BigInt(frame) * BigInt(parts[2] ?? 1);
}

// Compare a single-project export. Never follow file URLs from the document.
export function compareFirstLightXml(xml: string, expectedUrl: string) {
  check(XMLValidator.validate(xml) === true && !/<!ENTITY/i.test(xml), "xml");
  const root = new XMLParser({ ignoreAttributes: false, processEntities: false }).parse(xml).fcpxml;
  const event = root?.library?.event;
  const project = event?.project;
  const name = project?.["@_name"];
  check(event?.["@_name"] === "Morning Ritual" && /^First Light(?: \(Framekit [\w.-]+-[\da-f]{10}\))?$/.test(name), "identity");
  const sequence = project.sequence;
  check(atFrame(sequence?.["@_duration"], 636), "duration");
  check(atFrame(sequence["@_tcStart"] ?? "0s", 0), "timecode origin");
  const formats = [root.resources?.format].flat().filter(format => format?.["@_id"] === sequence["@_format"]);
  const format = formats[0];
  check(formats.length === 1 && format?.["@_width"] === "1920" && format["@_height"] === "1080"
    && atFrame(format["@_frameDuration"], 1), "format");
  const asset = root.resources?.asset;
  check(atFrame(asset?.["@_start"] ?? "0s", 0), "source origin");
  const length = /^(\d+)(?:\/(\d+))?s$/.exec(asset?.["@_duration"]);
  check(length, "source duration");
  const scale = BigInt(length[2] ?? 1);
  const sourceFrames = BigInt(length[1]!) * 24n;
  const media = asset?.["media-rep"];
  check(asset?.["@_id"] && asset["@_hasVideo"] === "1" && (asset["@_hasAudio"] ?? "0") === "0"
    && media?.["@_kind"] === "original-media" && media["@_src"] === expectedUrl, "media");
  const spine = sequence.spine;
  const clips = spine?.["asset-clip"];
  check(Array.isArray(clips) && clips.length === shots.length && Object.keys(spine).length === 1, "spine");
  let offset = 0;
  for (const [index, [start, duration]] of shots.entries()) {
    check(scale > 0n && BigInt(start + duration) * scale <= sourceFrames, "source duration");
    const clip = clips[index];
    check(clip?.["@_ref"] === asset["@_id"] && atFrame(clip["@_offset"], offset)
      && atFrame(clip["@_start"], start) && atFrame(clip["@_duration"], duration)
      && (clip["@_enabled"] ?? "1") === "1" && (clip["@_lane"] ?? "0") === "0"
      && Object.keys(clip).every(key => key.startsWith("@_") || key === "metadata"), "shot " + (index + 1));
    offset += duration;
  }
  return { scope: "xml-only", clips: clips.length, frames: offset, projectNameMatchesExactly: name === "First Light" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , document, source] = process.argv;
  try {
    check(document && source, "expected FCPXML and source paths");
    const xml = await readFile(document, "utf8");
    const comparison = compareFirstLightXml(xml, pathToFileURL(source).href);
    console.log(JSON.stringify({ ...comparison, sourceDigest: await verifyFirstLightSource(source),
      xmlDigest: createHash("sha256").update(xml).digest("hex") }));
  } catch (error) {
    console.error(error instanceof Error && error.message.startsWith("FIRST_LIGHT_") ? error.message : "FIRST_LIGHT_INPUT_UNAVAILABLE");
    process.exitCode = 1;
  }
}
