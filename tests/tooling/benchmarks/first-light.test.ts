import assert from "node:assert/strict";
import test from "node:test";
import { compileTimelineIrToFcpxml } from "@framekit/final-cut/fcpxml";
import { compareFirstLightXml, verifyFirstLightSource } from "../../../scripts/benchmarks/first-light.js";

const time = (frames: number) => ({ value: String(frames), timescale: "24" });
const source = "/media/Moka.mp4";
const url = "file:///media/Moka.mp4";

function productXml() {
  // Independently transcribed in seconds from the original, unadjusted edit.
  const starts = [18, 32, 41, 52, 137, 150, 157, 175, 210, 263, 290.75];
  const cuts = [0, 2, 4, 5.5, 7, 9, 10.5, 12.5, 16, 18.5, 24.5, 26.5];
  return compileTimelineIrToFcpxml({
    schemaVersion: 1,
    project: { id: "project", name: "First Light" },
    revision: { id: "edit", sequence: 1, timestamp: "2026-12-25T00:00:00.000Z" },
    sequence: {
      storyElements: [], markers: [], captions: [], id: "sequence", name: "First Light", durationTime: time(636), frameDuration: time(1),
      occurrences: starts.map((start, index) => ({
        id: "shot-" + index, name: "Shot " + index, track: 0, role: "video", mediaId: "moka",
        startTime: time(cuts[index]! * 24), durationTime: time((cuts[index + 1]! - cuts[index]!) * 24),
        sourceStartTime: time(start * 24),
      })),
    },
    resources: [{
      id: "moka", name: "Moka.mp4", source, mediaKind: "video",
      metadata: { durationTime: time(7234), streams: [
        { kind: "video", width: 1920, height: 1080, frameRate: { value: "24", timescale: "1" } },
      ] },
    }],
  }, { target: {
    provider: "final-cut", libraryUid: "library", eventUid: "event", eventName: "Morning Ritual",
    projectUid: "project", sequenceUid: "sequence",
  } });
}

test("unchanged First Light compiler output proves only the reference cut", () => {
  const { xml, destination } = productXml();
  assert.deepEqual(compareFirstLightXml(xml, url), {
    scope: "xml-only", clips: 11, frames: 636, projectNameMatchesExactly: destination.projectName === "First Light",
  });
  assert.equal(compareFirstLightXml(xml.replace('start="18s"', 'start="432/24s"'), url).frames, 636);
});

test("First Light distinguishes the approved display name from legacy exports", () => {
  const { xml, destination } = productXml();
  const exact = xml.replace(destination.projectName, "First Light");
  assert.equal(compareFirstLightXml(exact, url).projectNameMatchesExactly, true);
  const legacy = exact.replace("First Light", "First Light (Framekit edit-1-0123456789)");
  assert.equal(compareFirstLightXml(legacy, url).projectNameMatchesExactly, false);
});

test("First Light requires the source to cover the last out-point exactly or beyond", () => {
  const { xml } = productXml();
  const withDuration = (duration: string) => xml.replace(/(<asset [^>]*?)duration="[^"]+"/, `$1duration="${duration}"`);
  assert.equal(compareFirstLightXml(withDuration("7026/24s"), url).frames, 636);
  for (const duration of ["1s", "7025999/24000s", "1/0s", ""]) {
    assert.throws(() => compareFirstLightXml(withDuration(duration), url), /source duration/);
  }
});

for (const [before, after] of [
  ['start="18s"', 'start="32s"'], ['offset="2s"', 'offset="3s"'],
  ['duration="2s"', 'duration="1s"'], ['duration="53/2s"', 'duration="26s"'],
  ['hasAudio="0"', 'hasAudio="1"'], ['width="1920"', 'width="1280"'],
  ['frameDuration="1/24s"', 'frameDuration="1/25s"'], [url, url + ".other"],
  ['<spine>', '<spine><gap duration="1s"/>'], ['</asset-clip>', '<audio ref="a"/></asset-clip>'],
  ['<asset-clip ', '<asset-clip enabled="0" '],
  ['<asset ', '<asset hasAudio="1" '],
  ['start="0s"', 'start="1s"'], ['<sequence ', '<sequence tcStart="1s" '],
  ['</spine>', '<asset-clip ref="extra"/></spine>'],
  ['Morning Ritual', 'Other'], ['First Light', 'Other'],
] as const) {
  test("First Light rejects drift in " + before, () => {
    const { xml } = productXml();
    const changed = xml.replace(before, after);
    assert.notEqual(changed, xml);
    assert.throws(() => compareFirstLightXml(changed, url), /FIRST_LIGHT/);
  });
}

test("First Light rejects missing and substituted source bytes", async () => {
  await assert.rejects(verifyFirstLightSource(import.meta.filename + ".missing"), /ENOENT/);
  await assert.rejects(verifyFirstLightSource(import.meta.filename), /FIRST_LIGHT_SOURCE/);
});
