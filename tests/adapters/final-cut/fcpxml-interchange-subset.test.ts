import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  FCPXML_INTERCHANGE_SUBSET_SPEC,
  FcpxmlSubsetError,
  applyFcpxmlSubsetRevision,
  characterizeFcpxmlSubsetIrInteroperability,
  extractFcpxmlSubsetManifest,
  validateFcpxmlSubset,
} from "@framekit/final-cut/fcpxml";

const FINAL_CUT_DTD =
  "/Applications/Final Cut Pro.app/Contents/Frameworks/Interchange.framework/Versions/A/Resources/FCPXMLv1_11.dtd";

function validateWithDtd(xml: string, dir: string, name: string): Promise<void> {
  return writeFile(join(dir, name), xml, "utf8").then(() => {
    execFileSync("xmllint", ["--noout", "--dtdvalid", pathToFileURL(FINAL_CUT_DTD).href, join(dir, name)]);
  });
}

const FIXTURE_A = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.11">
  <resources>
    <format id="r1" name="FFVideoFormat1080p2997" frameDuration="1001/30000s" width="1920" height="1080"/>
    <format id="r2" name="FFAudioFormat48000" frameDuration="1001/30000s"/>
    <asset id="a1" name="interview.mov" start="0s" duration="300300/30000s" hasVideo="1" hasAudio="1" format="r1" audioSources="1" audioChannels="2" audioRate="48000">
      <media-rep kind="original-media" src="file:///Users/example/media/interview.mov"/>
    </asset>
    <asset id="a2" name="music.wav" start="0s" duration="600600/30000s" hasAudio="1" format="r2" audioSources="1" audioChannels="2" audioRate="48000">
      <media-rep kind="original-media" src="file:///Users/example/media/music.wav"/>
    </asset>
    <effect id="e1" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>
  </resources>
  <library>
    <event name="Revision Event" uid="event-uid-a">
      <project name="Cut A" uid="project-uid-a">
        <sequence format="r1" duration="150150/30000s" tcStart="0s" tcFormat="NDF">
          <spine>
            <asset-clip ref="a1" offset="0s" name="Intro" start="10010/30000s" duration="90090/30000s" format="r1">
              <title ref="e1" lane="1" offset="20020/30000s" name="Opening Title" start="0s" duration="60060/30000s">
                <text>
                  <text-style ref="ts1">Welcome to Framekit</text-style>
                </text>
                <text-style-def id="ts1">
                  <text-style font="Helvetica" fontSize="64" fontFace="Regular" alignment="center"/>
                </text-style-def>
              </title>
              <asset-clip ref="a2" lane="-1" offset="10010/30000s" name="Underscore" start="0s" duration="90090/30000s" audioRole="music" format="r2">
                <adjust-volume amount="-14dB"/>
              </asset-clip>
            </asset-clip>
            <asset-clip ref="a1" offset="90090/30000s" name="Body" start="120120/30000s" duration="60060/30000s" format="r1"/>
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;

const FIXTURE_EXTERNAL = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.11">
  <resources>
    <format id="r1" name="FFVideoFormat1080p2997" frameDuration="1001/30000s" width="1920" height="1080"/>
    <format id="r2" name="FFAudioFormat48000" frameDuration="1001/30000s"/>
    <asset id="a1" name="interview.mov" start="0s" duration="300300/30000s" hasVideo="1" hasAudio="1" format="r1" audioSources="1" audioChannels="2" audioRate="48000">
      <media-rep kind="original-media" src="file:///Users/example/media/interview.mov"/>
    </asset>
    <asset id="a2" name="music.wav" start="0s" duration="600600/30000s" hasAudio="1" format="r2" audioSources="1" audioChannels="2" audioRate="48000">
      <media-rep kind="original-media" src="file:///Users/example/media/music.wav"/>
    </asset>
    <effect id="e1" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>
  </resources>
  <library>
    <event name="Revision Event" uid="event-uid-a">
      <project name="Cut External" uid="project-uid-external">
        <sequence format="r1" duration="150150/30000s" tcStart="0s" tcFormat="NDF">
          <spine>
            <asset-clip ref="a1" offset="0s" name="Intro Part 1" start="10010/30000s" duration="45045/30000s" format="r1">
              <title ref="e1" lane="1" offset="15015/30000s" name="Opening Title" start="0s" duration="30030/30000s">
                <text>
                  <text-style ref="ts1">Welcome to Framekit</text-style>
                </text>
                <text-style-def id="ts1">
                  <text-style font="Helvetica" fontSize="64" fontFace="Regular" alignment="center"/>
                </text-style-def>
              </title>
              <asset-clip ref="a2" lane="-1" offset="10010/30000s" name="Underscore" start="0s" duration="45045/30000s" audioRole="music" format="r2">
                <adjust-volume amount="-14dB"/>
              </asset-clip>
            </asset-clip>
            <asset-clip ref="a1" offset="45045/30000s" name="Intro Part 2" start="55055/30000s" duration="45045/30000s" format="r1"/>
            <asset-clip ref="a1" offset="90090/30000s" name="Body" start="120120/30000s" duration="60060/30000s" format="r1"/>
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;

describe("FCPXML interchange subset boundary (#927)", () => {
  it("publishes explicit versioned subset specification without losslessness or native editability claims", () => {
    assert.equal(FCPXML_INTERCHANGE_SUBSET_SPEC.subsetId, "framekit-fcpxml-subset-v1");
    assert.deepEqual(FCPXML_INTERCHANGE_SUBSET_SPEC.supportedVersions, ["1.11"]);
    assert.equal(FCPXML_INTERCHANGE_SUBSET_SPEC.claimsGeneralLosslessness, false);
    assert.equal(FCPXML_INTERCHANGE_SUBSET_SPEC.claimsNativeEditability, false);
    assert.ok(FCPXML_INTERCHANGE_SUBSET_SPEC.supportedFeatures.includes("primary-asset-clips"));
    assert.ok(FCPXML_INTERCHANGE_SUBSET_SPEC.supportedFeatures.includes("negative-audio-lanes"));
    assert.ok(FCPXML_INTERCHANGE_SUBSET_SPEC.supportedFeatures.includes("parent-relative-attachment"));
    assert.ok(FCPXML_INTERCHANGE_SUBSET_SPEC.supportedFeatures.includes("basic-editable-title-text"));
    assert.ok(FCPXML_INTERCHANGE_SUBSET_SPEC.rejectedCategories.includes("unknown-effects"));
    assert.ok(FCPXML_INTERCHANGE_SUBSET_SPEC.rejectedCategories.includes("retime-and-nesting"));
    assert.ok(FCPXML_INTERCHANGE_SUBSET_SPEC.rejectedCategories.includes("unsafe-passthrough"));
  });

  it("extracts independent semantic manifest for A and external fixtures preserving negative lanes, parent-relative timing, titles, and sources", () => {
    const manifestA = extractFcpxmlSubsetManifest(FIXTURE_A);
    assert.equal(manifestA.subsetId, "framekit-fcpxml-subset-v1");
    assert.equal(manifestA.fcpxmlVersion, "1.11");
    assert.equal(manifestA.sources.length, 2);
    assert.equal(manifestA.sources[0]?.representationKind, "original-media");
    assert.equal(manifestA.primaryClips.length, 2);

    const intro = manifestA.primaryClips[0]!;
    assert.equal(intro.name, "Intro");
    assert.equal(intro.offset, "0s");
    assert.equal(intro.start, "10010/30000s");
    assert.equal(intro.duration, "90090/30000s");
    assert.equal(intro.attachedAudio.length, 1);
    assert.equal(intro.attachedAudio[0]!.lane, -1);
    assert.equal(intro.attachedAudio[0]!.parentRelativeOffset, "10010/30000s");
    assert.equal(intro.attachedAudio[0]!.role, "music");
    assert.equal(intro.attachedAudio[0]!.gainDb, -14);
    assert.equal(intro.attachedTitles.length, 1);
    assert.equal(intro.attachedTitles[0]!.lane, 1);
    assert.equal(intro.attachedTitles[0]!.parentRelativeOffset, "20020/30000s");
    assert.equal(intro.attachedTitles[0]!.text, "Welcome to Framekit");

    const manifestExternal = extractFcpxmlSubsetManifest(FIXTURE_EXTERNAL);
    assert.equal(manifestExternal.primaryClips.length, 3);
    assert.equal(manifestExternal.primaryClips[0]!.name, "Intro Part 1");
    assert.equal(manifestExternal.primaryClips[0]!.attachedAudio[0]!.lane, -1);
    assert.equal(manifestExternal.primaryClips[0]!.attachedAudio[0]!.parentRelativeOffset, "10010/30000s");
    assert.equal(manifestExternal.primaryClips[0]!.attachedTitles[0]!.text, "Welcome to Framekit");
  });

  it("preserves all supported fields across external -> B revision edits while updating versioned project identity", () => {
    const resultB = applyFcpxmlSubsetRevision(FIXTURE_EXTERNAL, {
      destination: {
        projectName: "Cut B",
        projectUid: "project-uid-b",
      },
      edits: [
        {
          kind: "update-title-text",
          parentOrdinal: 0,
          titleIndex: 0,
          text: "Welcome to Framekit v2",
        },
        {
          kind: "update-audio-gain",
          parentOrdinal: 0,
          audioIndex: 0,
          gainDb: -18,
        },
      ],
    });

    assert.equal(resultB.beforeManifest.project.uid, "project-uid-external");
    assert.equal(resultB.afterManifest.project.uid, "project-uid-b");
    assert.equal(resultB.afterManifest.project.name, "Cut B");

    // Re-parse emitted B independently to verify exact round-trip preservation.
    const reparsedB = extractFcpxmlSubsetManifest(resultB.xml);
    assert.deepEqual(reparsedB, resultB.afterManifest);
    assert.equal(reparsedB.primaryClips.length, 3);
    assert.equal(reparsedB.primaryClips[0]!.start, "10010/30000s");
    assert.equal(reparsedB.primaryClips[0]!.duration, "45045/30000s");
    assert.equal(reparsedB.primaryClips[0]!.attachedAudio[0]!.lane, -1);
    assert.equal(reparsedB.primaryClips[0]!.attachedAudio[0]!.parentRelativeOffset, "10010/30000s");
    assert.equal(reparsedB.primaryClips[0]!.attachedAudio[0]!.gainDb, -18);
    assert.equal(reparsedB.primaryClips[0]!.attachedTitles[0]!.lane, 1);
    assert.equal(reparsedB.primaryClips[0]!.attachedTitles[0]!.parentRelativeOffset, "15015/30000s");
    assert.equal(reparsedB.primaryClips[0]!.attachedTitles[0]!.text, "Welcome to Framekit v2");
    assert.equal(reparsedB.primaryClips[1]!.name, "Intro Part 2");
    assert.equal(reparsedB.primaryClips[2]!.name, "Body");
    assert.deepEqual(reparsedB.sources, resultB.beforeManifest.sources);
  });

  it(
    "validates A, external, and emitted B against Final Cut Pro's FCPXML 1.11 DTD",
    {
      skip: !existsSync(FINAL_CUT_DTD)
        ? "requires installed Final Cut Pro FCPXML 1.11 DTD and xmllint; run on macOS with Final Cut Pro"
        : false,
    },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "framekit-927-dtd-"));
      try {
        const resultB = applyFcpxmlSubsetRevision(FIXTURE_EXTERNAL, {
          destination: { projectName: "Cut B", projectUid: "project-uid-b" },
          edits: [{ kind: "update-title-text", parentOrdinal: 0, titleIndex: 0, text: "DTD Verified Title" }],
        });
        await validateWithDtd(FIXTURE_A, dir, "a.fcpxml");
        await validateWithDtd(FIXTURE_EXTERNAL, dir, "external.fcpxml");
        await validateWithDtd(resultB.xml, dir, "b.fcpxml");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("characterizes Timeline IR interoperability separately from the XML-preserving boundary", () => {
    const report = characterizeFcpxmlSubsetIrInteroperability(FIXTURE_A);
    assert.equal(report.canonicalAuthoredModel, "timeline-ir");
    assert.equal(report.claimsGeneralLosslessness, false);
    assert.equal(report.claimsNativeEditability, false);
    assert.ok(report.preservedInTimelineIr.includes("primary-asset-clip-order-and-rational-ranges"));
    assert.ok(report.preservedInTimelineIr.includes("basic-title-text"));
    assert.ok(report.requiresXmlPreservingBoundary.includes("parent-relative-attachment-offsets"));
    assert.ok(report.requiresXmlPreservingBoundary.includes("negative-audio-lane-xml-structure"));
    assert.ok(report.requiresXmlPreservingBoundary.includes("declared-source-representation-elements"));
    assert.equal(report.observedCounts.primaryClips, 2);
    assert.equal(report.observedCounts.negativeLaneAudioClips, 1);
    assert.equal(report.observedCounts.basicTitles, 1);
  });

  describe("negative controls (fail closed)", () => {
    it("rejects version drift", () => {
      const drifted = FIXTURE_A.replace('version="1.11"', 'version="1.10"');
      assert.throws(
        () => validateFcpxmlSubset(drifted),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_UNSUPPORTED_VERSION",
      );
    });

    it("rejects unsupported story elements such as compound/ref-clip, mc-clip, sync-clip, audition, and live-drawing", () => {
      for (const snippet of [
        '<ref-clip ref="a1" offset="0s" name="Compound" duration="30030/30000s"/>',
        '<mc-clip ref="a1" offset="0s" name="Multicam" duration="30030/30000s"/>',
        '<sync-clip offset="0s" name="Synced" duration="30030/30000s"/>',
        '<audition offset="0s"/>',
        '<live-drawing offset="0s" duration="30030/30000s"/>',
      ]) {
        const xml = FIXTURE_A.replace("</spine>", `${snippet}</spine>`);
        assert.throws(
          () => validateFcpxmlSubset(xml),
          (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_UNSUPPORTED_ELEMENT",
          `expected rejection for ${snippet}`,
        );
      }
    });

    it("rejects unknown or unsupported effects", () => {
      const withVideoFilter = FIXTURE_A.replace(
        '<adjust-volume amount="-14dB"/>',
        '<adjust-volume amount="-14dB"/><filter-audio ref="e1" name="Mystery"/>',
      );
      assert.throws(
        () => validateFcpxmlSubset(withVideoFilter),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_UNSUPPORTED_EFFECT",
      );

      const withUnknownTitleEffect = FIXTURE_A.replace(
        '.../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti',
        '.../Titles.localized/Custom/Fancy3D.moti',
      );
      assert.throws(
        () => validateFcpxmlSubset(withUnknownTitleEffect),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_UNSUPPORTED_EFFECT",
      );
    });

    it("rejects retime and nested spines", () => {
      const withTimeMap = FIXTURE_A.replace(
        '<adjust-volume amount="-14dB"/>',
        '<adjust-volume amount="-14dB"/><timeMap><timept time="0s" value="0s"/></timeMap>',
      );
      assert.throws(
        () => validateFcpxmlSubset(withTimeMap),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_UNSUPPORTED_RETIME_OR_NESTING",
      );

      const withNestedSpine = FIXTURE_A.replace(
        '<adjust-volume amount="-14dB"/>',
        '<adjust-volume amount="-14dB"/><spine/>',
      );
      assert.throws(
        () => validateFcpxmlSubset(withNestedSpine),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_UNSUPPORTED_RETIME_OR_NESTING",
      );
    });

    it("rejects unsafe passthrough attributes and unknown child elements", () => {
      const withUnknownAttr = FIXTURE_A.replace('name="Body"', 'name="Body" customPluginAttr="1"');
      assert.throws(
        () => validateFcpxmlSubset(withUnknownAttr),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_UNSAFE_PASSTHROUGH",
      );
    });

    it("rejects timing loss and out-of-bounds parent-relative attachment offsets", () => {
      const floatTime = FIXTURE_A.replace('duration="60060/30000s"', 'duration="2.5s"');
      assert.throws(
        () => validateFcpxmlSubset(floatTime),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_INVALID_TIMING",
      );

      // Parent clip starts at 10010/30000s with duration 90090/30000s (parent range [10010, 100100]).
      // Setting attached audio offset to 5000/30000s precedes parent start!
      const detachedOffset = FIXTURE_A.replace(
        'lane="-1" offset="10010/30000s"',
        'lane="-1" offset="5000/30000s"',
      );
      assert.throws(
        () => validateFcpxmlSubset(detachedOffset),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_INVALID_ATTACHMENT",
      );
    });

    it("rejects audio attachment loss and duplicate source URLs under distinct asset IDs", () => {
      const positiveAudioLane = FIXTURE_A.replace('lane="-1"', 'lane="1"');
      assert.throws(
        () => validateFcpxmlSubset(positiveAudioLane),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_INVALID_ATTACHMENT",
      );

      const duplicateUrl = FIXTURE_A.replace(
        '<effect id="e1"',
        '<asset id="a3" name="dup.wav" start="0s" duration="600600/30000s" hasAudio="1" format="r2"><media-rep kind="original-media" src="file:///Users/example/media/music%2Ewav"/></asset><effect id="e1"',
      );
      assert.throws(
        () => validateFcpxmlSubset(duplicateUrl),
        (error: unknown) => error instanceof FcpxmlSubsetError && error.code === "FCPXML_SUBSET_AMBIGUOUS_SOURCE",
      );
    });
  });
});
