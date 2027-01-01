import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { canonicalFilePath } from "@framekit/final-cut/fcpxml";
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
export function compareFirstLightXml(xml: string, expectedUrl: string, active?: Target) {
  return compareLinkedCut(xml, expectedUrl, {
    event: "Morning Ritual", project: "First Light", frames: 636, shots,
    legacy: /^First Light \(Framekit [\w.-]+-[\da-f]{10}\)$/,
  }, active);
}

export function compareLinkedCut(xml: string, expectedUrl: string, reference: {
  event: string; project: string; frames: number; shots: readonly (readonly [number, number])[]; legacy?: RegExp;
}, active?: Target) {
  const { shots } = reference;
  check(XMLValidator.validate(xml) === true && !/<!ENTITY/i.test(xml), "xml");
  const root = new XMLParser({
    ignoreAttributes: false, processEntities: true, trimValues: false,
    tagValueProcessor: (_, value) => value.trim(), // Ignore indentation without trimming identity attributes.
  }).parse(xml).fcpxml;
  const event = root?.library?.event;
  const project = event?.project;
  const name = project?.["@_name"];
  check(event?.["@_name"] === reference.event && (name === reference.project || reference.legacy?.test(name)), "identity");
  // Import IDs may be remapped. Bind only the independent export to the
  // observed foreground UIDs. Sequence UIDs may be absent in FCPXML.
  if (active) {
    const sequenceUid = project.sequence?.["@_uid"];
    check(event["@_uid"] === active.event && project["@_uid"] === active.project
      && (sequenceUid === undefined || sequenceUid === active.sequence), "readback target");
  }
  const ids = new Set<string>();
  for (const resource of Object.values(root.resources ?? {}).flat() as Record<string, string>[]) {
    const id = resource?.["@_id"];
    check(id?.trim() && !ids.has(id), "resource identity");
    ids.add(id);
  }
  const sequence = project.sequence;
  check(atFrame(sequence?.["@_duration"], reference.frames), "duration");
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
  check(offset === reference.frames, "total");
  return { scope: "xml-only", clips: clips.length, frames: offset, projectNameMatchesExactly: name === reference.project };
}

const targetKeys = ["library", "event", "project", "sequence"] as const;
type Target = Record<typeof targetKeys[number], string>;

// Compare independently collected fields. This does not attest to their provenance,
// candidate eligibility, playback, editability or prior-project preservation.
export function compareFirstLightSession(product: string, readback: string, sourceUrl: string, evidence: {
  expected: Target; active: Target; foreground: boolean; dispatches: number; duplicates: number;
  assisted: boolean; interventions: number; productDigest: string; dispatchedDigest: string;
}) {
  check(evidence.foreground === true && targetKeys.every(key => {
    const id = evidence.expected?.[key];
    return typeof id === "string" && id.trim() && id === evidence.active?.[key];
  }), "active target");
  check(evidence.dispatches === 1 && evidence.duplicates === 0 && evidence.assisted === false
    && evidence.interventions === 0, "automatic dispatch");
  check(createHash("sha256").update(product).digest("hex") === evidence.productDigest
    && evidence.productDigest === evidence.dispatchedDigest, "product bytes");
  const cut = compareFirstLightXml(readback, sourceUrl, evidence.active);
  check(compareFirstLightXml(product, sourceUrl).projectNameMatchesExactly && cut.projectNameMatchesExactly, "project name");
  return { scope: "handoff-comparison-only", frames: cut.frames, clips: cut.clips };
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

const scenarios = ["empty", "otherActive", "rebuild"] as const;
type SessionObservation = Parameters<typeof compareFirstLightSession>[3] & {
  session: string; destinationUrl: string; product: string; readback: string; sourceUrl: string;
  previous: Target | null; fromSource: boolean; elapsedMs: number; toolCalls: number; errors: number;
  shellCommands: number; repositoryReads: number; xmlChanges: number; externalAutomation: number;
};

// Null means no measurement. Compare observations only, without inferring
// native eligibility, session provenance or approval from a matching row.
export function firstLightMatrix(observations: Record<typeof scenarios[number], SessionObservation | null>) {
  const sessions = new Set<string>();
  const destinations = new Set<string>();
  const libraries = new Set<string>();
  const rows = scenarios.map(scenario => {
    const run = observations[scenario];
    if (run === null) return { scenario, status: "unmeasured" as const };
    check(run && typeof run.session === "string" && run.session.trim() && !sessions.has(run.session.trim()), "session");
    sessions.add(run.session.trim());
    const { previous, active, elapsedMs, toolCalls, errors, dispatches, duplicates, interventions } = run;
    if (scenario === "empty") check(previous === null, "empty baseline");
    if (scenario === "otherActive") check(previous, "active baseline");
    if (scenario === "rebuild") check(run.fromSource === true, "rebuild");
    if (previous !== null) {
      check(targetKeys.every(key => typeof previous?.[key] === "string" && previous[key].trim())
        && previous.library !== active.library && previous.project !== active.project && previous.sequence !== active.sequence, "prior target");
    }
    check([elapsedMs, toolCalls, errors].every(n => Number.isSafeInteger(n) && n >= 0) && toolCalls > 0, "metrics");
    check(run.shellCommands === 0 && run.repositoryReads === 0 && run.xmlChanges === 0
      && run.externalAutomation === 0, "MCP only");
    compareFirstLightSession(run.product, run.readback, run.sourceUrl, run);
    const option = new XMLParser({ ignoreAttributes: false }).parse(run.product).fcpxml["import-options"]?.option;
    check(option?.["@_key"] === "library location" && option["@_value"] === run.destinationUrl
      && typeof run.destinationUrl === "string", "destination option");
    let destination: string;
    try {
      destination = canonicalFilePath(run.destinationUrl, true);
    } catch {
      throw new Error("FIRST_LIGHT_MISMATCH: distinct destination");
    }
    check(!destinations.has(destination) && !libraries.has(active.library), "distinct destination");
    destinations.add(destination);
    libraries.add(active.library);
    return { scenario, status: "compared" as const, elapsedMs, toolCalls, errors, dispatches, duplicates, interventions };
  });
  return { scope: "handoff-comparison-only" as const, rows };
}
