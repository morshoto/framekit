import assert from "node:assert/strict";
import test from "node:test";
import { selectScenarioPrerequisites, summarizeScenario } from "./report.mjs";

const passed = (wallMs, peakRssKiB) => ({ status: "passed", wallMs, peakRssKiB, artifactVerified: true });

test("summarizes paired samples with median, range and candidate delta", () => {
  const result = summarizeScenario("render", [passed(2, 40), passed(5, 50), passed(1, 30)],
    [passed(2, 60), passed(4, 80), passed(9, 100)]);
  assert.equal(result.status, "compared");
  assert.deepEqual(result.metrics.wallMs, {
    baseline: { min: 1, median: 2, max: 5 }, candidate: { min: 2, median: 4, max: 9 }, medianDelta: 2,
  });
  assert.equal(result.metrics.peakRssKiB.medianDelta, 40);
  assert.equal(result.samples.baseline.length, 3);
});

test("failed or unverified work escapes every performance aggregate", () => {
  const good = [passed(8, 50), passed(9, 50), passed(10, 50)];
  for (const bad of [
    { status: "failed", stage: "artifact-verification", wallMs: 0.1 },
    { ...passed(0.1, 1), artifactVerified: false },
    { ...passed(0.1, 1), peakRssKiB: Number.NaN },
  ]) {
    const result = summarizeScenario("render", good, [good[0], bad, good[2]]);
    assert.equal(result.status, "incomplete");
    assert.equal(result.metrics, undefined);
    assert.equal(result.samples.candidate[1], bad);
  }
});

test("requires three paired measurements and identifies unsupported scenarios", () => {
  const good = [passed(8, 50), passed(9, 50), passed(10, 50)];
  assert.equal(summarizeScenario("render", good, good.slice(1)).status, "incomplete");
  const unavailable = { status: "unsupported", reason: "required-tool-missing" };
  const result = summarizeScenario("render", good, [unavailable, unavailable, unavailable]);
  assert.equal(result.status, "unsupported");
  assert.equal(result.metrics, undefined);
});

test("cold discovery and read-only statistics require only wall time", () => {
  const samples = [100, 200, 300].map(wallMs => ({ status: "passed", wallMs }));
  assert.deepEqual(Object.keys(summarizeScenario("initialize", samples, samples).metrics), ["wallMs"]);
  assert.deepEqual(Object.keys(summarizeScenario("inspect", samples, samples).metrics), ["wallMs"]);
});

test("render-only prerequisites leave read-only inspection measurable", () => {
  const tools = [
    "headless.project.create", "headless.media.register", "headless.edit.execute",
    "headless.project.inspect", "headless.render", "headless.fcpxml.export",
  ];
  assert.deepEqual(selectScenarioPrerequisites(tools, ["ps"]), { inspect: [], render: ["ps"] });
  assert.deepEqual(selectScenarioPrerequisites(tools.filter(tool => tool !== "headless.render"), []), {
    inspect: [], render: ["headless.render"],
  });
  assert.deepEqual(selectScenarioPrerequisites(tools.filter(tool => tool !== "headless.project.inspect"), []), {
    inspect: ["headless.project.inspect"], render: [],
  });
  assert.deepEqual(selectScenarioPrerequisites(tools, ["ffprobe"]), { inspect: ["ffprobe"], render: ["ffprobe"] });
});
