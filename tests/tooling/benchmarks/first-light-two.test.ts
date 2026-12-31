import assert from "node:assert/strict";
import test from "node:test";
import { compareSecondCut, routeMatrix, type Trial } from "../../../scripts/benchmarks/first-light-two.js";

// Synthetic contract only. No approved footage, saved jobs or native approvals.
const fixture = {
  revision: "synthetic-v1", event: "Fixture Event", project: "Fixture Project",
  sourceUrl: "file:///fixture/source.mov", sourceDigest: "a".repeat(64),
  shots: [[24, 60], [160, 60], [250, 72], [375, 72], [500, 80],
    [750, 80], [900, 84], [1200, 84], [1600, 88]],
} as const;

function document() {
  let offset = 0;
  const clips = fixture.shots.map(([start, frames]) => {
    const clip = `<asset-clip ref="a" offset="${offset}/24s" start="${start}/24s" duration="${frames}/24s"/>`;
    offset += frames;
    return clip;
  });
  return `<fcpxml><resources><format id="f" width="1920" height="1080" frameDuration="1/24s"/>
    <asset id="a" hasVideo="1" hasAudio="0" duration="100s"><media-rep kind="original-media" src="${fixture.sourceUrl}"/></asset>
    </resources><library><event name="Fixture Event"><project name="Fixture Project"><sequence duration="680/24s" format="f">
    <spine>${clips.join("")}</spine></sequence></project></event></library></fcpxml>`;
}

test("nine linked occurrences allow repeated sources but reject flattening and timing drift", () => {
  const xml = document();
  const compare = (value: string) => compareSecondCut(value, fixture, fixture.sourceDigest);
  assert.deepEqual(compare(xml), { scope: "xml-only", clips: 9, cuts: 8, frames: 680 });
  for (const value of [xml.replace("160/24s", "161/24s"), xml.replace("680/24s", "636/24s"),
    xml.replace("Fixture Project", "Old"), xml.replace("source.mov", "render.mp4"),
    xml.replace('hasAudio="0"', 'hasAudio="1"'), xml.replace('ref="a"', 'ref="offline"'),
    xml.replace(/<spine>.*<\/spine>/s, '<spine><asset-clip ref="a" duration="680/24s"/></spine>')]) {
    assert.throws(() => compare(value), /FIRST_LIGHT/);
  }
  assert.throws(() => compareSecondCut(xml, fixture, "b".repeat(64)), /source/);
  assert.throws(() => compareSecondCut(xml, { ...fixture, shots: fixture.shots.slice(1) }, fixture.sourceDigest));
});

test("nine-shot readback rejects a matching cut from a different foreground project", async () => {
  const { compareSecondReadback } = await import("../../../scripts/benchmarks/first-light-two.js");
  const active = { library: "L", event: "E", project: "P", sequence: "S" };
  const xml = document().replace("<event ", '<event uid="E" ').replace("<project ", '<project uid="P" ');
  const compare = (value: string, observed = active) =>
    compareSecondReadback(value, fixture, fixture.sourceDigest, active, observed);
  assert.equal(compare(xml).scope, "xml-only");
  assert.equal(compare(xml.replace("<sequence ", '<sequence uid="S" ')).frames, 680);
  for (const other of [document(), xml.replace('uid="P"', 'uid="old"'), xml.replace('uid="E"', 'uid="old"'),
    xml.replace("<sequence ", '<sequence uid="old" ')]) assert.throws(() => compare(other), /target/);
  for (const field of Object.keys(active)) assert.throws(() => compare(xml, { ...active, [field]: "other" }), /target/);
});

test("missing, simulated and assisted evidence never count as unattended native success", () => {
  const trial: Trial = { route: "gui-xml", scenario: "cold-launch", mode: "simulation", build: "fixture",
    job: "job", attempt: "a", revision: fixture.revision, target: "target", elapsedMs: 50,
    focusChanges: 2, interventions: 0, dispatches: 1, projects: 1, lastStage: "open",
    evidence: ["trace"], wrongTarget: false, priorChanged: false, lateEffect: false };
  const empty = routeMatrix([]);
  assert.equal(empty.length, 36);
  assert.ok(empty.every(row => row.verdict === "BLOCKED" && row.trials === 0));
  const rows = routeMatrix([trial, { ...trial, mode: "assisted", attempt: "b", interventions: 1 }]);
  const first = rows.find(row => row.trials)!;
  assert.equal(first.verdict, "BLOCKED");
  assert.equal(first.unattended, 0);
  assert.deepEqual([first.simulated, first.assisted, first.trials], [1, 1, 2]);
  for (const change of [{ wrongTarget: true }, { priorChanged: true }, { projects: 2 },
    { dispatches: 2 }, { lateEffect: true }]) {
    assert.equal(routeMatrix([{ ...trial, ...change }]).find(row => row.trials)?.verdict, "FAIL");
  }
  assert.throws(() => routeMatrix([trial, trial]), /duplicate/);
  assert.doesNotMatch(JSON.stringify(rows), /fixture|trace|target|job/);
});

test("compare XML attribute characters exactly once without custom entities", () => {
  const expected = { ...fixture, event: "A & B", project: 'Cut "II"', sourceUrl: "file:///fixture/a&b.mov" };
  const xml = document().replace("Fixture Event", "A &amp; B").replace("Fixture Project", "Cut &quot;II&quot;")
    .replace(fixture.sourceUrl, "file:///fixture/a&amp;b.mov");
  const compare = (input: string) => compareSecondCut(input, expected, fixture.sourceDigest);
  assert.equal(compare(xml).frames, 680);
  assert.throws(() => compare(xml.replace("A &amp;", "A &amp;amp;")), /identity/);
  assert.throws(() => compare('<!DOCTYPE fcpxml [<!ENTITY a "A">]>' + xml), /FIRST_LIGHT/);
});
