import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createOrInspectRun } from "../../../scripts/native-qa/run-store.js";
import { publisherTargetDigest } from "../../../scripts/native-qa/publisher-supervision.js";

export const publisherTarget = { libraryPath: "/fixture/library", projectId: "fixture-project", sequenceId: "fixture-sequence", revisionId: "fixture-revision" };
export const manifest = {
  qaRunId: "qa-fixture-1", candidateCommit: "a".repeat(40), candidateTree: "b".repeat(40),
  packageDigest: "1".repeat(64), mcpDigest: "8".repeat(64), pluginDigest: "2".repeat(64), extensionDigest: "3".repeat(64),
  artifactDigest: "4".repeat(64), sourceDigest: "5".repeat(64), targetDigest: publisherTargetDigest(publisherTarget),
  operation: "rough-cut-publish" as const, authorizationDigest: "7".repeat(64),
};
export const cleanGitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));


export async function createQaPublisherFixture(root: string, createRun = true) {
  const sources = join(root, ".publisher-sources");
  await mkdir(sources);
  const names = [["a", "clip-a.mp4"], ["b", "clip-b.mp4"], ["c", "clip-c.mp4"], ["m", "generated-music.wav"]] as const;
    const entries = [];
    for (const [mediaId, name] of names) {
      const source = join(sources, name); const content = `synthetic-${mediaId}`;
      await writeFile(source, content);
      entries.push({ mediaId, source, sha256: createHash("sha256").update(content).digest("hex") });
    }
    const url = (name: string) => pathToFileURL(join(sources, name)).href;
    const xml = `<?xml version="1.0"?><fcpxml version="1.11"><resources><format id="f" frameDuration="1/24s" width="1280" height="720"/>
      <asset id="a" name="clip-a.mp4" src="${url("clip-a.mp4")}" duration="24s" hasVideo="1" format="f"/>
      <asset id="b" name="clip-b.mp4" src="${url("clip-b.mp4")}" duration="15s" hasVideo="1" format="f"/>
      <asset id="c" name="clip-c.mp4" src="${url("clip-c.mp4")}" duration="14s" hasVideo="1" format="f"/>
      <asset id="m" name="generated-music.wav" src="${url("generated-music.wav")}" duration="30s" hasAudio="1"/>
      <effect id="t" name="Basic Title" uid="basic"/></resources><library><event><project uid="p" name="Fixture"><sequence format="f" duration="30s"><spine>
      <asset-clip ref="b" offset="0s" start="5s" duration="8s"><title ref="t" lane="1" offset="5s" duration="6s"><text>FrameKit MVP Test</text></title><asset-clip ref="m" lane="1" audioRole="music" offset="5s" start="0s" duration="30s"><adjust-volume amount="-12dB"/></asset-clip></asset-clip>
      <asset-clip ref="a" offset="8s" start="10s" duration="12s"/><asset-clip ref="c" offset="20s" start="2s" duration="10s"/>
      </spine></sequence></project></event></library></fcpxml>`;
    const artifact = join(sources, "fixture.fcpxml"); await writeFile(artifact, xml);
    const bound = { ...manifest, artifactDigest: createHash("sha256").update(xml).digest("hex"),
      sourceDigest: createHash("sha256").update(JSON.stringify({ profile: "publisher-e2e-v1", sources: entries })).digest("hex") };
    if (createRun) await createOrInspectRun(root, bound);
  return { bound, artifact, entries, sources };
}

