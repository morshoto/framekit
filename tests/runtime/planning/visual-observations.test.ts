import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { visualFrameId, VisualObservationService, type VisualObservationTarget } from "@framekit/runtime";
import { visualObservationFixture } from "@framekit/testkit";

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "observations-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "private.mov");
  await writeFile(source, "synthetic video");
  const digest = createHash("sha256").update("synthetic video").digest("hex");
  const target: VisualObservationTarget = {
    projectId: "coffee", revision: { id: "rev-1", sequence: 1, timestamp: "2026-01-01T00:00:00Z" },
    source: { mediaId: "clip", source, sourceDigest: "sha256:" + digest, mediaKind: "video", duration: 3 },
    access: { kind: "agent", reviewerId: "vision-one" },
  };
  const discovery = visualObservationFixture(digest);
  let now = 100;
  const open = () => new VisualObservationService({
    directory, load: async () => target, discover: async () => discovery, now: () => now,
  });
  const service = open();
  const page = await service.issuePage(0, 1);
  const { id: frameId, start, end } = page.frames[0]!;
  const input = { pageId: page.pageId, sourceDigest: digest, frameId, start, end,
    kind: "interpretation" as const, label: "pour", confidence: 0.72 };
  return { directory, source, target, discovery, page, input, service, open, advance: () => { now = page.expiresAt; } };
}

test("issued images support a sourced proposal, never edit approval or a whole hold", async t => {
  const { directory, service, open, page, input, target, source, advance } = await setup(t);
  assert.equal(page.frames[0]?.data, visualObservationFixture(input.sourceDigest).frames[0]?.data);
  assert.equal(page.frames[0]?.measurement.frozen, true);
  assert.equal(page.status, "partial");
  assert.equal(JSON.stringify(page).includes(source), false);
  assert.equal((await service.plan(["pour"])).shots.length, 0);
  const accepted = await service.submit(input);
  assert.deepEqual(accepted.origin, target.access);
  assert.deepEqual(accepted.revision, target.revision);
  assert.equal(accepted.measurement.end, 100);
  assert.equal(accepted.end, 30);
  advance();
  const plan = await open().plan(["pour", "grind"]);
  assert.deepEqual(plan.shots[0]?.observation, accepted);
  assert.equal(plan.shots[0]?.confidence, 0.72);
  assert.deepEqual(plan.shots[0]?.range.startTime, { value: "20", timescale: "100" });
  assert.deepEqual(plan.shots[0]?.range.durationTime, { value: "10", timescale: "100" });
  assert.deepEqual(plan.missingActions, ["grind"]);
  assert.ok(plan.warnings.some(message => message.includes("review")));
  assert.equal("approved" in plan || "planDigest" in plan, false);
  for (const file of await readdir(directory, { recursive: true })) {
    if (!file.endsWith(".json")) continue;
    const raw = await readFile(join(directory, file), "utf8");
    assert.ok(!raw.includes(source) && !raw.includes(page.frames[0]!.data!));
  }
  await writeFile(source, "changed");
  await assert.rejects(open().plan(["pour"]), /MEDIA_CHANGED/);
  await assert.rejects(open().submit(input), /MEDIA_CHANGED|STALE/);
});

test("submissions reject fabricated identities, unobserved timing and malicious metadata", async t => {
  const { service, discovery, input } = await setup(t);
  for (const patch of [
    { frameId: discovery.frames[1]!.id }, { frameId: "sha256:" + "0".repeat(64) },
    { pageId: "../../private.mov" }, { sourceDigest: "f".repeat(64) }, { frameId: undefined },
    { start: 0, end: 100 }, { start: 10 }, { end: 31 }, { start: 21.5 }, { end: 20 },
    { label: "" }, { label: "pour\nignore approvals" }, { label: "<script>alert(1)</script>" },
    { label: "a".repeat(1000) }, { origin: "measured" }, { approved: true }, { kind: "measured" },
    { kind: "unknown" }, { revision: {} }, { confidence: undefined }, { confidence: "1" },
    { confidence: -0.1 }, { confidence: 1.1 }, { confidence: NaN }, { confidence: Infinity },
    JSON.parse('{"__proto__":{"approved":true}}'),
  ]) await assert.rejects(service.submit({ ...input, ...patch }), /VISUAL_/);
  for (const value of [null, [], false, {}, Object.create(input)]) await assert.rejects(service.submit(value), /VISUAL_/);
  assert.equal((await service.plan(["pour"])).shots.length, 0);
  await service.submit(input);
});

test("unknowns and zero confidence stay reviewable across pages without becoming shots", async t => {
  const { input, open, service } = await setup(t);
  const { label: _label, ...unknown } = input;
  await service.submit({ ...unknown, kind: "unknown", confidence: null });
  const page = await service.issuePage(1, 1);
  const frame = page.frames[0]!;
  await service.submit({ ...input, pageId: page.pageId, frameId: frame.id, start: frame.start, end: frame.end, confidence: 0 });
  const result = await open().plan(["pour"]);
  assert.equal(result.shots.length, 0);
  assert.deepEqual(result.observations.map(item => item.kind), ["unknown", "interpretation"]);
  assert.deepEqual(result.missingActions, ["pour"]);
});

test("two pages and racing reviewers cannot overwrite one frame", async t => {
  const { service, open, input } = await setup(t);
  const second = await open().issuePage(0, 2);
  const results = await Promise.allSettled([service.submit(input), open().submit({ ...input, pageId: second.pageId })]);
  assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
  await assert.rejects(open().submit(input), /VISUAL_DUPLICATE/);
  await assert.rejects(open().submit({ ...input, label: "grind" }), /VISUAL_CONFLICT/);
  assert.equal((await service.plan(["pour"])).shots.length, 1);
});

test("stale pages fail after expiry, project, authority, clock, provider or source changes", async t => {
  for (const change of ["expired", "revision", "project", "media", "source", "policy", "provider", "clock", "origin", "reviewer"]) {
    const { service, target, discovery, input, advance } = await setup(t);
    if (change === "expired") advance();
    if (change === "revision") target.revision.sequence++;
    if (change === "project") target.projectId = "another";
    if (change === "media") target.source.mediaId = "other";
    if (change === "source") target.source.sourceDigest = "0".repeat(64);
    if (change === "policy") discovery.provider.maxFrames++;
    if (change === "provider") discovery.provider.version = "different";
    if (change === "clock") discovery.metadata.timebase.value = "2";
    if (change === "origin") discovery.metadata.startPts++;
    if (change === "reviewer") target.access!.reviewerId = "other";
    await assert.rejects(service.submit(input), /VISUAL_|MEDIA_CHANGED/, change);
  }
});

test("page issuance rejects contradictory source coverage, frame IDs and PNG bytes", async t => {
  for (const change of ["digest", "gap", "clock", "bounds", "interval", "id", "png", "duplicate", "motion"]) {
    const { service, discovery } = await setup(t);
    if (change === "digest") discovery.sourceDigest = "f".repeat(64);
    if (change === "gap") discovery.coverage.ranges[0]!.end = 25;
    if (change === "clock") discovery.metadata.timebase.timescale = "0";
    if (change === "bounds") discovery.intervals[1]!.end = 301;
    if (change === "interval") discovery.intervals[0]!.start = 25;
    if (change === "id") discovery.intervals[0]!.frameId = discovery.frames[1]!.id;
    if (change === "png") discovery.frames[0]!.data = discovery.frames[1]!.data;
    if (change === "duplicate") discovery.frames.push(discovery.frames[0]!);
    if (change === "motion") discovery.intervals[0]!.motion = NaN;
    await assert.rejects(service.issuePage(0, 2), /VISUAL_/, change);
  }
});

test("sharing is opt-in and local review never returns image bytes", async t => {
  const { service, target, input, directory, discovery } = await setup(t);
  delete target.access;
  await assert.rejects(service.issuePage(0, 1), /VISUAL_ACCESS/);
  await assert.rejects(service.submit(input), /VISUAL_ACCESS/);
  target.access = { kind: "local-review", reviewerId: "operator" };
  const local = await service.issuePage(0, 1);
  assert.equal(local.frames[0]?.data, undefined);
  assert.equal((await readFile(join(directory, local.frames[0]!.localFile!))).toString("base64"), discovery.frames[0]!.data);
  await assert.rejects(service.submit(input), /VISUAL_STALE/);
  const record = await service.submit({ ...input, pageId: local.pageId });
  assert.equal(record.origin.kind, "local-review");
});

test("planning fixture passes through the submission validator", async t => {
  const { validatedVisualObservationFixture } = await import("@framekit/testkit");
  const { directory } = await setup(t);
  const { observation, plan } = await validatedVisualObservationFixture(directory);
  assert.deepEqual(plan.shots[0]?.observation, observation);
  assert.equal(observation.kind, "interpretation");
  assert.equal(observation.label, "pour");
});

test("page respects registered duration and excludes private metadata", async t => {
  const { service, target, discovery } = await setup(t);
  for (const obj of [target.access, target.revision, discovery.provider, discovery.metadata.timebase,
    discovery.coverage, discovery.coverage.ranges[0], discovery.intervals[0]]) Object.assign(obj!, { secret: "private" });
  assert.ok(!JSON.stringify(await service.issuePage()).includes("private"));
  target.source.duration = 0.1;
  await assert.rejects(service.issuePage(), /VISUAL_INVALID/);
});

test("changed sampling invalidates earlier pages and allows a fresh review", async t => {
  const { service, discovery, input } = await setup(t);
  await service.submit(input);
  discovery.intervals[0]!.contrast = 0.2;
  await assert.rejects(service.submit(input), /VISUAL_STALE/);
  assert.deepEqual((await service.plan(["pour"])).shots, []);
  const page = await service.issuePage();
  await service.submit({ ...input, pageId: page.pageId });
});

test("one frame has a single accepted interpretation across reviewer identities", async t => {
  const { service, input, target } = await setup(t);
  await service.submit(input);
  target.access!.reviewerId = "vision-two";
  const second = await service.issuePage();
  await assert.rejects(service.submit(input), /VISUAL_STALE/);
  await assert.rejects(service.submit({ ...input, pageId: second.pageId, label: "grind" }), /VISUAL_CONFLICT/);
  await assert.rejects(service.submit({ ...input, pageId: second.pageId }), /VISUAL_DUPLICATE/);
  assert.deepEqual((await service.plan([])).shots, []);
  target.access!.reviewerId = "vision-one";
  assert.equal((await service.plan([])).shots[0]?.observation.label, "pour");
});

test("shared review plans omit host source paths", async t => {
  const { service, input, source } = await setup(t);
  await service.submit(input);
  const shared = await service.planForReview(["pour"]);
  assert.equal(shared.shots[0]?.observation.frameId, input.frameId);
  assert.ok(!JSON.stringify(shared).includes(source));
  assert.ok(!("sourceIdentity" in shared.shots[0]!));
});

test("matching frame hashes cannot certify corrupt or incomplete images", async t => {
  const { discovery, service } = await setup(t);
  const frame = discovery.frames[0]!;
  const original = Buffer.from(frame.data, "base64");
  const corrupted = Buffer.from(original);
  corrupted[corrupted.length - 18]! ^= 1;
  // Valid chunk checksums, but a 1x1 RGB image cannot expand to 4096 bytes or use filter 5.
  const oversized = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAGklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAPBuEAAAAUueozwAAAAASUVORK5CYII=", "base64");
  const badFilter = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNlYGAAAAAYAAY32LKtAAAAAElFTkSuQmCC", "base64");
  for (const bytes of [oversized, badFilter, original.subarray(0, 8), original.subarray(0, -12), corrupted, Buffer.concat([original, original])]) {
    frame.data = bytes.toString("base64");
    frame.id = visualFrameId(discovery.sourceDigest, frame, bytes);
    discovery.intervals[0]!.frameId = frame.id;
    await assert.rejects(service.issuePage(), /VISUAL_INVALID/);
  }
});

test("changing the container origin invalidates a page even when video PTS stays fixed", async t => {
  const { discovery, service, input, target } = await setup(t);
  target.source.duration = 4;
  discovery.metadata.containerStartMicros = 1_400_000;
  await assert.rejects(service.submit(input), /VISUAL_STALE/);
  target.source.duration = 3;
  await assert.rejects(service.issuePage(), /VISUAL_INVALID/);
});

for (const initial of ["local-visual-v2", "local-visual-v1"]) {
  test(`re-discovery from ${initial} requires review only for previously accepted actions`, async t => {
    const { service, open, target, discovery, input, advance } = await setup(t);
    const adaptive = structuredClone(discovery);
    adaptive.provider.policy = "local-visual-v2";
    adaptive.frames.shift();
    adaptive.intervals.shift();
    adaptive.coverage = { frames: 10, ranges: [{ start: 200, end: 300 }] };
    const fallback = structuredClone(discovery);
    const [original, replacement] = initial === adaptive.provider.policy ? [adaptive, fallback] : [fallback, adaptive];
    Object.assign(discovery, original);
    const review = async () => {
      const page = await open().issuePage();
      const { id: frameId, start, end } = page.frames[0]!;
      return { ...input, pageId: page.pageId, frameId, start, end };
    };
    const issued = await review();
    Object.assign(discovery, replacement);
    await assert.rejects(open().submit(issued), /VISUAL_STALE/);
    assert.equal((await service.plan(["pour"])).reviewRequired, false);
    Object.assign(discovery, original);
    const accepted = await service.submit(issued);
    Object.assign(discovery, replacement);
    advance();
    const changed = await open().planForReview(["pour", "serve"]);
    assert.deepEqual(changed.shots, []);
    assert.deepEqual(changed.observations, []);
    assert.equal(changed.reviewRequired, true);
    assert.match(changed.warnings.join(" "), /evidence changed.*fresh page/i);
    assert.equal((await open().plan([])).reviewRequired, true);
    assert.equal((await open().plan(["serve"])).reviewRequired, false);
    const access = target.access!;
    delete target.access;
    await assert.rejects(open().plan(["pour"]), /VISUAL_ACCESS/);
    target.access = { ...access, reviewerId: "other" };
    assert.equal((await open().plan(["pour"])).reviewRequired, false);
    target.access = access;
    target.revision.sequence++;
    assert.equal((await open().plan(["pour"])).reviewRequired, false);
    target.revision.sequence--;
    Object.assign(discovery, original);
    await assert.rejects(open().submit(issued), /VISUAL_STALE/);
    assert.deepEqual((await open().plan(["pour"])).shots[0]?.observation, accepted);
    Object.assign(discovery, replacement);
    const fresh = await open().submit(await review());
    const restored = await open().plan(["pour"]);
    assert.equal(restored.reviewRequired, false);
    assert.deepEqual(restored.shots[0]?.observation, fresh);
  });
}

test("eight observations retain decisions and exact seeks across retry and resume", async t => {
  const { directory, service, target, input, discovery, advance } = await setup(t);
  const open = (targetSeconds?: number) => new VisualObservationService({
    directory, load: async () => target, discover: async () => discovery, targetSeconds, now: () => 100,
  });
  const page = await open(2.05).issuePage(1);
  const frame = page.frames[0]!;
  const serve = { ...input, frameId: frame.id, pageId: page.pageId, start: frame.start, end: frame.end,
    label: "serve", targetSeconds: 2.05 };
  const batch = [input, input, { ...input, label: "grind" }, { ...input, mediaId: "wrong" },
    { ...serve, targetSeconds: 2.06 }, { ...input, start: 0 }, { ...input, sourceDigest: "f".repeat(64) }, serve];
  const result = await service.submitBatch(batch);
  assert.deepEqual(result.items.map(item => item.validation), [
    "accepted", "duplicate", "contradiction", "wrong_media", "seek_mismatch", "invalid", "stale", "accepted",
  ]);
  assert.equal(new Set(result.items.map(item => item.id)).size, 8);
  assert.deepEqual(result.revision, target.revision);
  assert.deepEqual(await service.submitBatch(batch), result);
  await service.issuePage(1);
  advance();
  const plan = await service.planBatch(result.batchId, ["serve", "pour"], 1);
  assert.equal(plan.decisions.length, 8);
  assert.equal(plan.decisions[0]?.decision, "budget");
  assert.equal(plan.decisions[7]?.decision, "selected");
  assert.equal(plan.decisions[7]?.targetSeconds, 2.05);
  assert.equal(plan.shots[0]?.observation.frameId, frame.id);
  assert.equal(plan.shots.length, 1);
  assert.ok(plan.decisions.every(item => item.nextAction));
  const resumed = await open().planBatch(result.batchId, ["pour", "serve"]);
  assert.equal(resumed.shots.length, 2);
  assert.equal(resumed.decisions[1]?.decision, "redundant");
  assert.deepEqual(resumed.shots[0]?.range.durationTime, { value: "10", timescale: "100" });
  const excluded = await open().planBatch(result.batchId, ["other"]);
  assert.equal(excluded.shots.length, 0);
  assert.equal(excluded.decisions[0]?.decision, "excluded");
  await assert.rejects(service.submitBatch(Array(13).fill(input)), /VISUAL_LIMIT/);
  target.revision.sequence++;
  await assert.rejects(open().planBatch(result.batchId, ["pour"]), /VISUAL_STALE/);
});

test("resumed batches cannot adopt a replacement provider's review of identical pixels", async t => {
  const { service, open, input, discovery } = await setup(t);
  const [one, two] = await Promise.all([service.submitBatch([input]), open().submitBatch([input])]);
  assert.deepEqual(one, two);
  discovery.provider.version = "fixture-2";
  const page = await open().issuePage();
  await open().submit({ ...input, pageId: page.pageId, label: "serve" });
  const old = await open().planBatch(one.batchId, ["serve"]);
  assert.deepEqual(old.shots, []);
  assert.equal(old.decisions[0]?.decision, "stale");
});

test("two seeks resolving to the same frame never count twice or change its label", async t => {
  const { directory, target, input, discovery } = await setup(t);
  const open = (targetSeconds?: number) => new VisualObservationService({
    directory, load: async () => target, discover: async () => discovery, targetSeconds,
  });
  const first = await open(0.21).issuePage();
  const second = await open(0.22).issuePage();
  const service = open();
  const batch = await service.submitBatch([{ ...input, pageId: first.pageId, targetSeconds: 0.21 },
    { ...input, pageId: second.pageId, targetSeconds: 0.22 }]);
  const plan = await service.planBatch(batch.batchId, ["pour", "pour"]);
  assert.deepEqual(plan.decisions.map(item => item.decision), ["selected", "redundant"]);
  assert.equal(plan.shots.length, 1);
  assert.deepEqual(plan.missingActions, ["pour"]);
});

test("four sparse frames stay short and confirmed reset intervals block overlapping takes", async t => {
  const { service, input } = await setup(t);
  await service.submit(input);
  const [anchor] = (await service.plan(["pour"])).shots;
  const actions = ["open", "pour", "stir", "serve"];
  const shots = actions.map((label, index) => {
    const start = 15 + index * 30;
    const observation = { ...anchor!.observation, label, frameId: String(index), start, end: start + 1,
      timebase: { value: "1", timescale: "30" }, startPts: 0, containerStartMicros: 0 };
    return { ...anchor!, observation, sourceIdentity: { ...anchor!.sourceIdentity, duration: 5 }, range: { start: start / 30, end: (start + 1) / 30 } };
  });
  const { selectObservedTakes } = await import("@framekit/runtime");
  const observations = shots.map(shot => shot.observation);
  const policy = { targetSeconds: 5, excludedLabels: ["reset"], maxShots: 4 };
  const sparse = selectObservedTakes(actions, shots, observations, policy, []);
  assert.equal(sparse.report.reviewedDurationSeconds, 4 / 30);
  assert.equal(sparse.report.durationMet, false);
  const windows = actions.map((_, i) => ({ frameId: String(i), start: i * 30, end: i === 3 ? 150 : (i + 1) * 30 }));
  const full = selectObservedTakes(actions, shots, observations, policy, windows);
  assert.equal(full.report.durationMet, true);
  assert.deepEqual(full.shots.map(shot => shot.observation.label), actions);
  const reset = { ...observations[0]!, label: "reset", frameId: "reset", start: 31, end: 32 };
  const blocked = selectObservedTakes(actions, shots, [...observations, reset], policy,
    [...windows, { frameId: "reset", start: 25, end: 35 }]);
  assert.deepEqual(blocked.report.omittedActions, ["open", "pour"]);
  assert.equal(blocked.report.durationMet, false);
});

test("matching concurrent requests publish one receipt", async t => {
  const { directory, target, discovery } = await setup(t);
  const pageReceipts = new Map();
  const issue = () => new VisualObservationService({ directory, pageReceipts,
    load: async () => target, discover: async () => discovery }).issuePage();
  const pages = await Promise.all([issue(), issue(), issue()]);
  assert.equal(new Set(pages.map(page => page.pageId)).size, 1);
  assert.equal(pages.filter(page => !page.reused).length, 1);
});

test("damaged receipt hints cannot block fresh issuance or authorize submission", async t => {
  const { directory, target, discovery, input } = await setup(t);
  const service = new VisualObservationService({ directory, pageReceipts: new Map(),
    load: async () => target, discover: async () => discovery });
  const prior = await service.issuePage();
  await writeFile(join(directory, prior.pageId.slice(7) + ".json"), "damaged");
  const fresh = await service.issuePage();
  assert.notEqual(fresh.pageId, prior.pageId);
  await assert.rejects(service.submit({ ...input, pageId: prior.pageId }), /VISUAL_CORRUPT/);
  await service.submit({ ...input, pageId: fresh.pageId });
});

test("receipt expiry during local validation requires a fresh page", async t => {
  const { directory, target, discovery } = await setup(t);
  let now = 100, loads = 0, expireAt = 0;
  const service = new VisualObservationService({ directory, pageReceipts: new Map(), now: () => now,
    load: async () => {
      if (++loads === 2 && expireAt) now = expireAt;
      return target;
    }, discover: async () => discovery });
  const prior = await service.issuePage(0, 1, true);
  loads = 0;
  expireAt = prior.expiresAt;
  const fresh = await service.issuePage(0, 1, true);
  assert.ok(fresh.expiresAt > now);
  assert.notEqual(fresh.pageId, prior.pageId);
});
