import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptCreativeBrief, assertBriefBinding, type CreativeBrief } from "../../../packages/runtime/src/planning/creative-brief.js";

const brief: CreativeBrief = {
  schemaVersion: 1, id: "interview", version: 1,
  purpose: { kind: "specified", value: "interview short" },
  audience: { kind: "no-preference" },
  durationSeconds: { min: 30, max: 60 },
  aspectRatio: "9:16", theme: "warm", visualDirection: "natural",
  requiredContent: ["introduction"], excludedContent: ["private details"],
  speechPolicy: { kind: "specified", value: "preserve meaning" }, musicPolicy: { kind: "specified", value: "none" }, captionPolicy: { kind: "specified", value: "review" },
  sourceCoverage: [{ requirement: "introduction", sourceId: "camera", sourceDigest: "a".repeat(64), start: 0, end: 10 }],
  inferences: [{ field: "pacing", value: "measured", reason: "interview", accepted: true }],
  reviewPrompts: ["Is the tone warm enough?"],
};

test("acceptance binds every brief field and rejects subsequent changes", () => {
  const accepted = acceptCreativeBrief(brief);
  assertBriefBinding(accepted, structuredClone(brief));
  assert.throws(() => assertBriefBinding(accepted, { ...brief, musicPolicy: { kind: "specified", value: "background" } }), /STALE_BRIEF/);
  assert.throws(() => assertBriefBinding(accepted, { ...brief, version: 2 }), /STALE_BRIEF/);
});

test("acceptance requires complete coverage and reviewed inferences", () => {
  assert.throws(() => acceptCreativeBrief({ ...brief, sourceCoverage: [] }), /coverage/i);
  assert.throws(() => acceptCreativeBrief({ ...brief, inferences: [{ ...brief.inferences[0]!, accepted: false }] }), /inference/i);
  assert.throws(() => acceptCreativeBrief({ ...brief, durationSeconds: { min: 60, max: 30 } }), /duration/i);
});

test("accepted snapshot is independent of later caller mutation", () => {
  const input = structuredClone(brief);
  const accepted = acceptCreativeBrief(input);
  input.requiredContent.push("closing");
  assert.throws(() => assertBriefBinding(accepted, input), /STALE_BRIEF/);
});

test("review exposes missing coverage and pending inferences before acceptance", async () => {
  const { reviewCreativeBrief } = await import("../../../packages/runtime/src/planning/creative-brief.js");
  const draft = { ...brief, sourceCoverage: [], inferences: [{ ...brief.inferences[0]!, accepted: false }] };
  assert.deepEqual(reviewCreativeBrief(draft), { missingCoverage: ["introduction"], pendingInferences: ["pacing"] });
  assert.throws(() => acceptCreativeBrief(draft), /coverage|inference/i);
});

test("revision preserves identity, advances version and invalidates prior approval", async () => {
  const { reviseCreativeBrief } = await import("../../../packages/runtime/src/planning/creative-brief.js");
  const accepted = acceptCreativeBrief(brief);
  const revised = reviseCreativeBrief(brief, { ...brief, musicPolicy: { kind: "specified", value: "background" } });
  assert.equal(revised.id, brief.id);
  assert.equal(revised.version, 2);
  assert.throws(() => assertBriefBinding(accepted, revised), /STALE_BRIEF/);
  assert.throws(() => reviseCreativeBrief(brief, { ...brief, id: "other" }), /identity/i);
});

test("invalid or malformed drafts fail closed", () => {
  for (const patch of [
    { durationSeconds: null }, { requiredContent: null }, { inferences: null },
    { sourceCoverage: [{ requirement: "introduction", sourceId: "camera", start: 0, end: Infinity }] },
    { musicPolicy: "" }, { version: 1.5 },
  ]) {
    assert.throws(() => acceptCreativeBrief({ ...brief, ...patch } as CreativeBrief), /INVALID_BRIEF/);
  }
});

test("explicit no preference is distinguishable from missing audio choices", () => {
  const input = { ...brief, musicPolicy: { kind: "no-preference" }, captionPolicy: { kind: "specified", value: "review" } };
  assert.doesNotThrow(() => acceptCreativeBrief(input as unknown as CreativeBrief));
  assert.throws(() => acceptCreativeBrief({ ...input, musicPolicy: undefined } as unknown as CreativeBrief), /INVALID_BRIEF/);
});

test("brief identity is stable across object key ordering", () => {
  const reordered = { ...brief, purpose: { value: "interview short", kind: "specified" } } as CreativeBrief;
  assert.deepEqual(acceptCreativeBrief(brief), acceptCreativeBrief(reordered));
});

test("acceptance rejects values that cannot survive JSON persistence", () => {
  const unsafe = { ...brief, extra: undefined } as CreativeBrief;
  assert.throws(() => acceptCreativeBrief(unsafe), /INVALID_BRIEF.*JSON-safe/);
});

test("an inference cannot override an explicit user policy", () => {
  const conflicting = { ...brief, inferences: [{ field: "musicPolicy", value: "add music", reason: "upbeat", accepted: true }] };
  assert.throws(() => acceptCreativeBrief(conflicting), /explicit.*choice/i);
  const noPreference = { ...conflicting, musicPolicy: { kind: "no-preference" as const } };
  assert.doesNotThrow(() => acceptCreativeBrief(noPreference));
});

test("review examples cover different purposes and identify uncovered requirements", async () => {
  const { reviewCreativeBrief } = await import("../../../packages/runtime/src/planning/creative-brief.js");
  for (const purpose of ["talking-head interview", "highlights", "product demo"]) {
    const example = { ...brief, purpose: { kind: "specified" as const, value: purpose }, requiredContent: ["opening", "ending"], sourceCoverage: [{ requirement: "opening", sourceId: "source", sourceDigest: "b".repeat(64), start: 0, end: 1 }] };
    assert.deepEqual(reviewCreativeBrief(example).missingCoverage, ["ending"]);
    assert.throws(() => acceptCreativeBrief(example), /coverage/i);
  }
});

test("brief workflow is available to runtime consumers", async () => {
  const runtime = await import("../../../packages/runtime/src/index.js");
  assert.equal(typeof (runtime as Record<string, unknown>).reviewCreativeBrief, "function");
});


test("accepted source coverage is pinned and rechecked against registered media", async () => {
  const { assertBriefSourceCoverage, reviewCreativeBrief } = await import("../../../packages/runtime/src/planning/creative-brief.js");
  const missingDigest = { ...brief, sourceCoverage: [{ requirement: "introduction", sourceId: "camera", start: 0, end: 10 }] };
  assert.deepEqual(reviewCreativeBrief(missingDigest).missingCoverage, ["introduction"]);
  assert.throws(() => acceptCreativeBrief(missingDigest), /coverage/i);
  const accepted = acceptCreativeBrief(brief);
  const media = [{ mediaId: "camera", source: "source.mov", sourceDigest: "a".repeat(64), duration: 12 }];
  assert.doesNotThrow(() => assertBriefSourceCoverage(accepted, brief, media));
  assert.throws(() => assertBriefSourceCoverage(accepted, brief, []), /COVERAGE/);
  assert.throws(() => assertBriefSourceCoverage(accepted, brief, [{ ...media[0]!, sourceDigest: "b".repeat(64) }]), /COVERAGE/);
  assert.throws(() => assertBriefSourceCoverage(accepted, brief, [{ ...media[0]!, duration: 5 }]), /COVERAGE/);
  assert.throws(() => assertBriefSourceCoverage(accepted, brief, [media[0]!, media[0]!]), /COVERAGE/);
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonCreativeBriefStore } from "../../../packages/runtime/src/application/creative-brief-store.js";
import * as briefs from "../../../packages/runtime/src/planning/creative-brief.js";

const profile = {
  ...brief, audience: { kind: "specified" as const, value: "new viewers" },
  direction: {
    schemaVersion: 1 as const, intentId: "profile", deliveryFormat: "vertical-short",
    emotionalArc: ["curiosity", "relief"],
    scenes: [
      { sceneId: "intro", purpose: "identify the speaker", requires: ["introduction"] },
      { sceneId: "close", purpose: "let the answer settle", pacing: "unhurried", minSeconds: 4 },
    ],
  },
  inferences: [{ field: "direction.scenes.intro.pacing", value: "brisk", reason: "short opening", accepted: true }],
};

test("legacy-v1 and three directed v1 treatments survive JSON and store reopening", async () => {
  const explainer = { ...profile, direction: { ...profile.direction, intentId: "explainer",
    emotionalArc: ["question", "understanding"], scenes: [profile.direction.scenes[0]!,
      { sceneId: "demo", purpose: "show steps in order", pacing: "measured" }] } };
  const teaser = { ...profile, direction: { ...profile.direction, intentId: "teaser",
    emotionalArc: ["suspense", "surprise"], scenes: [
      { sceneId: "hook", purpose: "fast reveal", pacing: "rapid" }, profile.direction.scenes[0]!] } };
  const dir = await mkdtemp(join(tmpdir(), "direction-"));
  try {
    const digests = new Set<string>();
    for (const input of [brief, profile, explainer, teaser]) {
      const path = join(dir, digests.size + ".json");
      const store = new JsonCreativeBriefStore(path);
      const draft = await store.create("project", JSON.parse(JSON.stringify(input)));
      if (input === brief) assert.equal(draft.digest, "5be2cac29cf2a2ab9176b7de53a46a68a798c7440aa48b2160f8b0329d0c2e47");
      await store.accept("project", draft.digest);
      const reopened = await new JsonCreativeBriefStore(path).read("project");
      assert.deepEqual(reopened.brief, input);
      digests.add(reopened.digest);
    }
    assert.equal(digests.size, 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("direction rejects ambiguous IDs, unsupported schema and conflicting inference paths", () => {
  const [intro, close] = profile.direction.scenes;
  for (const patch of [{ schemaVersion: 2 }, { scenes: [] }, { scenes: [intro, intro] },
    { scenes: [intro, { ...close, minSeconds: -1 }] }, { emotionalArc: [""] }, { intentId: "" }]) {
    assert.throws(() => acceptCreativeBrief({ ...profile, direction: { ...profile.direction, ...patch } } as CreativeBrief), /INVALID_BRIEF/);
  }
  for (const field of ["direction.scenes.0.pacing", "direction.scenes.other.pacing", "direction.scenes.close.pacing", "direction.deliveryFormat", "direction.unknown"]) {
    assert.throws(() => acceptCreativeBrief({ ...profile, inferences: [{ ...profile.inferences[0]!, field }] }), /INVALID_BRIEF/);
  }
  assert.throws(() => acceptCreativeBrief({ ...profile, inferences: [{ ...profile.inferences[0]!, accepted: false }] }), /inference/);
});

test("review identifies affected scenes and blocks duration, exclusion and coverage conflicts", () => {
  const draft = { ...profile, durationSeconds: { min: 10, max: 20 }, direction: { ...profile.direction,
    scenes: profile.direction.scenes.map((scene, i) => ({ ...scene, minSeconds: i ? 10 : 12, requires: i ? ["private details"] : ["introduction"] })) } };
  assert.deepEqual(briefs.reviewCreativeBrief(draft).conflicts, [
    { kind: "duration", sceneIds: ["intro", "close"], shortfallSeconds: 2 },
    { kind: "excluded", sceneIds: ["close"], requirement: "private details" },
    { kind: "uncovered", sceneIds: ["close"], requirement: "private details" },
  ]);
  assert.deepEqual(briefs.reviewCreativeBrief(draft).missingCoverage, ["private details"]);
  assert.throws(() => acceptCreativeBrief({ ...draft, direction: profile.direction, durationSeconds: { min: 1, max: 3 } }), /duration/);
  assert.throws(() => acceptCreativeBrief({ ...brief, excludedContent: ["introduction"] }), /excluded/);
});

test("revision impact separates scene dependencies, transitions and approval", () => {
  const revised = briefs.reviseCreativeBrief(profile, { ...profile, direction: { ...profile.direction,
    scenes: profile.direction.scenes.map(scene => scene.sceneId === "close" ? { ...scene, pacing: "fast" } : scene) } });
  assert.throws(() => assertBriefBinding(acceptCreativeBrief(profile), revised), /STALE_BRIEF/);
  assert.deepEqual(briefs.directionImpact(profile, revised), {
    sceneIds: ["close"], transitions: [["intro", "close"]], recheckDuration: true,
  });
  const reordered = { ...profile, direction: { ...profile.direction, scenes: [...profile.direction.scenes].reverse() } };
  assert.deepEqual(briefs.directionImpact(profile, reordered).sceneIds, []);
  assert.deepEqual(briefs.directionImpact(profile, reordered).transitions, [["intro","close"],["close","intro"]]);
  for (const patch of [{ audience: brief.audience }, { durationSeconds: { min: 5, max: 10 } },
    { direction: { ...profile.direction, deliveryFormat: "story" } }, { inferences: [] }]) {
    assert.deepEqual(briefs.directionImpact(profile, { ...profile, ...patch }).sceneIds, "inferences" in patch ? ["intro"] : ["intro", "close"]);
  }
});

import { planBriefScenes } from "../../../packages/runtime/src/planning/scene-plan.js";

const grid = { value: "1", timescale: "24" };
const launch = {
  ...brief, durationSeconds: { min: 20, max: 20 }, requiredContent: ["R", "S", "D", "B"], inferences: [],
  direction: { schemaVersion: 1 as const, intentId: "launch", scenes: [
    { sceneId: "reveal", purpose: "show product", requires: ["R"], minSeconds: 2, pacing: "unhurried" },
    { sceneId: "setup", purpose: "identify input", requires: ["S"], minSeconds: 3, pacing: "brisk" },
    { sceneId: "demo", purpose: "show operation", requires: ["D"], minSeconds: 4, pacing: "brisk" },
    { sceneId: "benefit", purpose: "explain outcome", requires: ["B"], minSeconds: 2, pacing: "unhurried" },
  ] },
  sourceCoverage: ["R", "S", "D", "B"].map((requirement, i) => ({
    ...brief.sourceCoverage[0]!, requirement, start: [0, 6, 11, 21][i]!, end: [6, 11, 21, 27][i]!,
  })),
};

test("launch and tutorial redistribute capped frame budgets without moving event bindings", () => {
  const promo = planBriefScenes(launch, grid);
  assert.deepEqual(promo.scenes.map(s => s.budgetFrames), [129, 99, 123, 129]);
  assert.equal(promo.totalFrames, 480);
  const scenes = [1, 2, 0, 3].map((index, i) => ({
    ...launch.direction.scenes[index]!, pacing: ["measured", "deliberate", "brisk", "brisk"][i]!,
  }));
  const tutorial = planBriefScenes({ ...launch, direction: { ...launch.direction, scenes } }, grid);
  assert.deepEqual(tutorial.scenes.map(s => s.budgetFrames), [120, 208, 76, 76]);
  assert.deepEqual(tutorial.scenes.map(s => s.sceneId), ["setup", "demo", "reveal", "benefit"]);
  assert.deepEqual(tutorial.scenes.map(s => s.events[0]?.evidence?.start), [6, 11, 0, 21]);
  assert.equal(tutorial.totalFrames, 480);
});

test("impossible targets expose minimum contributions or unused source capacity without padding", () => {
  for (const [seconds, kind] of [[10, "minimum"], [28, "capacity"]] as const) {
    const plan = planBriefScenes({ ...launch, durationSeconds: { min: seconds, max: seconds } }, grid);
    assert.deepEqual(plan.scenes.map(s => s.minimumFrames), [48, 72, 96, 48]);
    assert.equal(plan.conflicts[0]?.kind, kind);
    assert.equal(plan.conflicts[0]?.shortfallFrames, 24);
    assert.equal(plan.totalFrames, undefined);
    assert.ok(plan.scenes.every(s => s.budgetFrames === undefined));
  }
});

test("a scene cannot borrow missing, excluded or overlapping evidence", () => {
  const missing = planBriefScenes({ ...launch, sourceCoverage: launch.sourceCoverage.filter(c => c.requirement !== "D") }, grid);
  assert.deepEqual(missing.missingEvents, ["D"]);
  assert.equal(missing.scenes[2]!.events[0]!.status, "missing");
  assert.equal(missing.totalFrames, undefined);
  assert.deepEqual(planBriefScenes({ ...launch, excludedContent: ["B"] }, grid).missingEvents, ["B"]);
  const alias = structuredClone(launch);
  alias.sourceCoverage[1]!.start = 5;
  alias.sourceCoverage[1]!.sourceId = "alias";
  assert.equal(planBriefScenes(alias, grid).conflicts[0]?.kind, "overlap");
});

test("hard endpoints override preferences and contradictory first scenes require revision", () => {
  const scenes = launch.direction.scenes.map((scene, i) => i === 1 ? { ...scene, position: "first" as const } : scene);
  const direction = { ...launch.direction, scenes };
  assert.equal(planBriefScenes({ ...launch, direction }, grid).scenes[0]?.sceneId, "setup");
  scenes[0] = { ...scenes[0]!, position: "first" };
  assert.equal(planBriefScenes({ ...launch, direction }, grid).conflicts[0]?.kind, "order");
  assert.throws(() => acceptCreativeBrief({ ...launch, direction }), /order/);
});

test("frame rounding uses rational time and stable IDs for equal remainders", () => {
  const equal = { ...launch, durationSeconds: { min: 11.04, max: 11.04 },
    direction: { ...launch.direction, scenes: launch.direction.scenes.map(s => ({ ...s, pacing: "brisk" })) } };
  assert.deepEqual(planBriefScenes(equal, grid).scenes.map(s => s.budgetFrames), [48, 72, 96, 49]);
  const ntsc = planBriefScenes(launch, { value: "1001", timescale: "30000" });
  assert.equal(ntsc.totalFrames, 599);
  assert.equal(ntsc.scenes[0]?.minimumFrames, 60);
  assert.equal(ntsc.scenes[0]?.capacityFrames, 179);
  assert.throws(() => planBriefScenes(launch, { value: "0", timescale: "1" }), /frame/i);
});

test("unassigned global events remain visible and legacy briefs derive stable scenes", () => {
  const draft = { ...launch, requiredContent: [...launch.requiredContent, "extra"] };
  assert.deepEqual(planBriefScenes(draft, grid).missingEvents, ["extra"]);
  const legacy = planBriefScenes(brief, grid);
  assert.equal(legacy.scenes[0]?.events[0]?.requirement, "introduction");
  assert.equal(legacy.scenes[0]?.purpose, "introduction");
});

test("an excluded interval blocks overlapping aliases but allows touching boundaries", () => {
  const excluded = { ...launch.sourceCoverage[0]!, sourceId: "alias", requirement: "private details",
    sourceDigest: "sha256:" + "a".repeat(64), start: 26.99, end: 28 };
  const input = { ...launch, sourceCoverage: [...launch.sourceCoverage, excluded] };
  const plan = planBriefScenes(input, grid);
  assert.equal(plan.totalFrames, undefined);
  assert.equal(plan.scenes[3]!.events[0]!.status, "excluded");
  assert.deepEqual(plan.missingEvents, ["B"]);
  excluded.start = 27;
  assert.equal(planBriefScenes(input, grid).totalFrames, 480);
});

test("ambiguous and repeated actions never receive reusable budgets", () => {
  const ambiguous = planBriefScenes({ ...launch, sourceCoverage: [...launch.sourceCoverage, launch.sourceCoverage[0]!] }, grid);
  assert.equal(ambiguous.conflicts[0]?.kind, "ambiguous");
  assert.equal(ambiguous.totalFrames, undefined);
  const repeated = structuredClone(launch);
  repeated.direction.scenes[1]!.requires.push("R");
  assert.equal(planBriefScenes(repeated, grid).conflicts[0]?.kind, "duplicate");
});

test("one event cannot consume another event's only output frame", () => {
  const input = structuredClone(launch);
  input.sourceCoverage[0]!.end = 0.01;
  input.direction.scenes[1]!.requires.push("R");
  input.direction.scenes.shift();
  assert.equal(planBriefScenes(input, grid).conflicts[0]?.kind, "coverage");
});

import { planReferenceTreatments } from "../../../packages/runtime/src/planning/reference-treatments.js";

test("reference treatments change rhythm at fixed duration without losing required events", () => {
  const plan = planBriefScenes(launch, grid);
  const result = planReferenceTreatments(plan, 20, { medianSeconds: 3, shotSeconds: [2, 4] });
  assert.deepEqual(result.map(r => r.name), ["calm", "social"]);
  assert.notDeepEqual(result[0]!.shots.map(s => s.frames), result[1]!.shots.map(s => s.frames));
  for (const candidate of result) {
    assert.equal(candidate.totalFrames, 480);
    assert.deepEqual(candidate.shots.map(s => s.evidence), launch.sourceCoverage);
    assert.ok(candidate.shots.every((s, i) => s.frames >= plan.scenes[i]!.minimumFrames &&
      s.frames <= plan.scenes[i]!.capacityFrames));
    assert.ok(candidate.tradeoff && candidate.rationale);
  }
});

test("reference median scales both treatments within duration and source bounds", () => {
  const plan = planBriefScenes({ ...launch, durationSeconds: { min: 11, max: 27 } }, grid);
  const durations = (medianSeconds: number) => planReferenceTreatments(plan, 11, { medianSeconds, shotSeconds: [medianSeconds] })
    .map(candidate => candidate.totalFrames);
  const slow = durations(5);
  const fast = durations(3);
  assert.ok(slow[0]! > fast[0]! && slow[1]! > fast[1]!);
  assert.ok(fast[0]! > fast[1]! && slow[0]! > slow[1]!);
  assert.ok(fast[1]! >= 264 && slow[0]! <= 648);
});

test("reference treatments reject missing events and indistinguishable locked budgets", () => {
  for (const draft of [{ ...launch, sourceCoverage: launch.sourceCoverage.slice(1) },
    { ...launch, durationSeconds: { min: 11, max: 11 } }]) {
    assert.throws(() => planReferenceTreatments(planBriefScenes(draft, grid), draft.durationSeconds.min,
      { medianSeconds: 2, shotSeconds: [2] }), /TREATMENT_UNAVAILABLE/);
  }
});

test("fixed length treatments can vary cuts inside one multi-event scene", () => {
  const draft = { ...launch, direction: { ...launch.direction, scenes: [
    { sceneId: "demo", purpose: "Show the process", requires: launch.requiredContent },
  ] } };
  const result = planReferenceTreatments(planBriefScenes(draft, grid), 20, { medianSeconds: 2, shotSeconds: [2] });
  const [calm, social] = result;
  assert.equal(calm!.totalFrames, social!.totalFrames);
  assert.ok(calm!.shots[0]!.frames > social!.shots[0]!.frames);
  for (const treatment of result) assert.deepEqual(treatment.shots.map(shot => shot.evidence), launch.sourceCoverage);
});
