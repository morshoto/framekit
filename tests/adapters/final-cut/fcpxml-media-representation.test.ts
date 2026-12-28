import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFinalCutNativeTargetResolver, FcpxmlDocumentAdapter } from "@framekit/final-cut";
import { canonicalSnapshotDigest } from "@framekit/runtime";

test("original media representations preserve canonical content across export directories", async () => {
  const directories = await Promise.all([0, 1].map(() => mkdtemp(join(tmpdir(), "framekit-media-rep-"))));
  try {
    const snapshots = [];
    for (const directory of directories) {
      const path = join(directory, "Info.fcpxml");
      await writeFile(path, `<fcpxml version="1.11"><resources>
        <asset id="r2" name="Original" duration="1s" hasVideo="1">
          <media-rep kind="proxy-media" src="file:///fixtures/proxy.mov"/>
          <media-rep kind="original-media" src="file:///fixtures/original%20media.mov"/>
        </asset></resources><library><event><project uid="project" name="QA">
        <sequence uid="sequence" duration="1s"><spine>
          <asset-clip ref="r2" name="Clip" offset="0s" duration="1s"/>
        </spine></sequence></project></event></library></fcpxml>`);
      snapshots.push(await new FcpxmlDocumentAdapter(path).readProject());
    }
    assert.equal(snapshots[0]!.media[0]!.source, "/fixtures/original media.mov");
    assert.equal(canonicalSnapshotDigest(snapshots[0]!), canonicalSnapshotDigest(snapshots[1]!));
  } finally {
    await Promise.all(directories.map(directory => rm(directory, { recursive: true, force: true })));
  }
});

test("FCPXML original representations honor the default kind and reject ambiguous sources", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-original-representations-"));
  try {
    const path = join(directory, "Info.fcpxml");
    await writeFile(path, `<fcpxml version="1.10"><resources>
      <asset id="default" duration="1s"><media-rep src="file:///fixtures/original.mov"/></asset>
      <asset id="ambiguous" duration="1s"><media-rep kind="original-media" src="file:///fixtures/a.mov"/><media-rep kind="original-media" src="file:///fixtures/b.mov"/></asset>
      <asset id="mixed" src="file:///fixtures/a.mov" duration="1s"><media-rep kind="original-media" src="file:///fixtures/b.mov"/></asset>
      </resources><library><event><project uid="p" name="QA"><sequence uid="s" duration="1s"><spine>
      <asset-clip ref="default" offset="0s" duration="1s"/>
      </spine></sequence></project></event></library></fcpxml>`);
    const snapshot = await new FcpxmlDocumentAdapter(path).readProject();
    assert.deepEqual(snapshot.media.map(({ mediaId, source }) => ({ mediaId, source })), [
      { mediaId: "default", source: "/fixtures/original.mov" },
      { mediaId: "ambiguous", source: "" },
      { mediaId: "mixed", source: "" },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FCPXML retains an explicit exact source range without inventing a missing origin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-source-range-"));
  try {
    const path = join(directory, "Info.fcpxml");
    await writeFile(path, `<fcpxml version="1.11"><resources>
      <asset id="a" start="10s" duration="4004/24000s" src="file:///fixtures/a.mov"/>
      <asset id="b" duration="1s" src="file:///fixtures/b.mov"/>
      </resources><library><event><project uid="p" name="QA"><sequence uid="s" duration="1s"><spine>
      <asset-clip ref="a" start="10s" offset="0s" duration="1001/24000s"/>
      </spine></sequence></project></event></library></fcpxml>`);
    const snapshot = await new FcpxmlDocumentAdapter(path).readProject();
    const range = (media: typeof snapshot.media[number]) => (media as typeof media & { sourceRange?: unknown }).sourceRange;
    assert.deepEqual(range(snapshot.media[0]!), { start: { value: "10", timescale: "1" }, duration: { value: "1001", timescale: "6000" } });
    assert.equal(range(snapshot.media[1]!), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("same-named sources and nested overlapping occurrences retain distinct bindings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-collision-fixture-"));
  try {
    const path = join(directory, "Info.fcpxml");
    await writeFile(path, `<fcpxml version="1.11"><resources>
      <asset id="a" name="same.mov" duration="12s" hasVideo="1"><media-rep kind="original-media" src="file:///fixtures/a/same.mov"/></asset>
      <asset id="b" name="same.mov" duration="12s" hasVideo="1"><media-rep kind="original-media" src="file:///fixtures/b/same.mov"/></asset>
      </resources><library><event><project uid="project" name="QA"><sequence uid="sequence" duration="12s"><spine>
      <asset-clip ref="a" name="same.mov" offset="0s" start="0s" duration="4s">
        <asset-clip ref="b" name="same.mov" lane="1" offset="0s" start="0s" duration="4s"/>
      </asset-clip>
      <asset-clip ref="a" name="same.mov" offset="4s" start="0s" duration="4s"/>
      <asset-clip ref="a" name="same.mov" offset="8s" start="0s" duration="4s"/>
      </spine></sequence></project></event></library></fcpxml>`);
    const snapshot = await new FcpxmlDocumentAdapter(path).readProject();
    assert.deepEqual(snapshot.media.map(({ mediaId, source }) => [mediaId, source]), [["a", "/fixtures/a/same.mov"], ["b", "/fixtures/b/same.mov"]]);
    assert.deepEqual(snapshot.timeline.clips.map(({ mediaId, track, startTime, durationTime }) => ({ mediaId, track, startTime, durationTime })), [
      { mediaId: "a", track: 0, startTime: { value: "0", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
      { mediaId: "b", track: 1, startTime: { value: "0", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
      { mediaId: "a", track: 0, startTime: { value: "4", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
      { mediaId: "a", track: 0, startTime: { value: "8", timescale: "1" }, durationTime: { value: "4", timescale: "1" } },
    ]);
    assert.equal(new Set(snapshot.timeline.clips.map(({ id }) => id)).size, 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing original media paths are not invented from resource names or IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-missing-source-"));
  try {
    const path = join(directory, "Info.fcpxml");
    await writeFile(path, `<fcpxml version="1.11"><resources>
      <asset id="r2" name="same.mov" duration="1s" hasVideo="1"/>
      <asset id="r3" duration="1s" hasVideo="1"><media-rep kind="proxy-media" src="file:///proxy.mov"/></asset>
      <asset id="r4" name="blank.mov" src="" duration="1s" hasVideo="1"/>
      <asset id="r5" name="remote.mov" src="https://example.test/remote.mov" duration="1s" hasVideo="1"/>
      </resources><library><event><project uid="project" name="QA">
      <sequence uid="sequence" duration="1s"><spine>
        <asset-clip ref="r2" offset="0s" duration="1s"/>
      </spine></sequence></project></event></library></fcpxml>`);
    const snapshot = await new FcpxmlDocumentAdapter(path).readProject();
    assert.deepEqual(snapshot.media.map(({ mediaId, source }) => ({ mediaId, source })), [
      { mediaId: "r2", source: "" },
      { mediaId: "r3", source: "" },
      { mediaId: "r4", source: "" },
      { mediaId: "r5", source: "https://example.test/remote.mov" },
    ]);
    let searches = 0;
    const resolve = createFinalCutNativeTargetResolver({
      searchMedia: async () => { searches++; return []; },
      locateOccurrence: async () => { throw new Error("unexpected occurrence discovery"); },
    });
    await assert.rejects(resolve(snapshot.timeline.clips[0]!, snapshot), /TARGET_MISMATCH: media r2 has no source binding/);
    const remoteClip = { ...snapshot.timeline.clips[0]!, mediaId: "r5" };
    await assert.rejects(resolve(remoteClip, snapshot), /TARGET_MISMATCH: independently observed Browser source/);
    assert.equal(searches, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FCPXML snapshots preserve explicit sequence timecode origin without inventing one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-sequence-origin-"));
  try {
    const read = async (attribute: string) => {
      const path = join(directory, attribute ? "explicit.fcpxml" : "missing.fcpxml");
      await writeFile(path, `<fcpxml version="1.11"><resources><format id="f" frameDuration="1001/24000s"/><asset id="a" duration="2s" hasVideo="1"><media-rep kind="original-media" src="file:///fixtures/a.mov"/></asset></resources><library><event><project uid="project" name="QA"><sequence uid="sequence" format="f" duration="2s" ${attribute}><spine><asset-clip ref="a" offset="3600s" start="0s" duration="2s"/></spine></sequence></project></event></library></fcpxml>`);
      return new FcpxmlDocumentAdapter(path).readProject();
    };
    const explicit = await read('tcStart="3600s"');
    const missing = await read("");
    assert.deepEqual(explicit.timeline.timecodeStart, { value: "3600", timescale: "1" });
    assert.equal(missing.timeline.timecodeStart, undefined);
    assert.notEqual(canonicalSnapshotDigest(explicit), canonicalSnapshotDigest(missing));
    const { createTimelineIrFromProjectSnapshot } = await import("@framekit/runtime");
    assert.deepEqual(createTimelineIrFromProjectSnapshot(explicit).sequence.timecodeStart, { value: "3600", timescale: "1" });
    assert.equal(createTimelineIrFromProjectSnapshot(missing).sequence.timecodeStart, undefined);
    await assert.rejects(read('tcStart="bad"'), /FCPXML_INVALID_TIME/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("FCPXML does not silently normalize ambiguous file URLs into trusted local originals", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-original-locator-"));
  try {
    const path = join(directory, "Info.fcpxml");
    const invalid = [
      "file:///fixtures/a.mov?version=other", "file:///fixtures/a.mov#other",
      "file:///fixtures/%2e%2e/fixtures/a.mov", "file:///fixtures/%00a.mov",
      "file:fixtures/a.mov", "file://remote/fixtures/a.mov", "file:///fixtures/a.mov%20",
    ];
    const resources = invalid.map((src, index) =>
      '<asset id="r' + index + '" duration="1s"><media-rep kind="original-media" src="' + src + '"/></asset>').join("");
    await writeFile(path, '<fcpxml version="1.11"><resources>' + resources + '</resources><library><event>' +
      '<project uid="p" name="QA"><sequence uid="s" duration="1s"><spine><asset-clip ref="r0" offset="0s" duration="1s"/>' +
      '</spine></sequence></project></event></library></fcpxml>');
    const project = await new FcpxmlDocumentAdapter(path).readProject();
    assert.deepEqual(project.media.map(media => media.source), invalid);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
