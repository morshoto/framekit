import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { manifest } from "../../../scripts/research/public-surface/library.mjs";
import { compare, history } from "./readback.mjs";

const xml = readFileSync(new URL("../../../scripts/research/public-surface/silent-680.fcpxml", import.meta.url), "utf8");
const expected = {
  ...manifest, sequence: "Q", offline: false, unrelated: "prior-v1",
};
const envelope = { operation: "import-1", attempt: "a1", sample: 2 };
const observe = (route, evidence = {}) => compare(expected, { route, ...envelope }, { route, ...envelope, ...evidence });

test("closed and GUI exports expose ordered ranges independently of media and foreground evidence", () => {
  for (const route of ["closed-cli", "gui-xml"]) {
    const result = observe(route, { xml, closed: true });
    for (const key of ["destination", "event", "project", "order", "sourceIn", "sourceOut",
      "offsets", "frames", "width", "height", "fps", "source"]) assert.equal(result.fields[key], "match", key);
    assert.deepEqual(result.observed.sourceOut, [80, 176, 272, 368, 464, 560, 656, 752, 808]);
    for (const key of ["sequence", "sourceDigest", "offline", "audio", "revision", "unrelated"])
      assert.equal(result.fields[key], "unknown", key);
    assert.equal(result.terminal, false);
    assert.equal(result.active, "unknown");
  }
  assert.equal(observe("closed-cli", { xml }).fields.project, "unknown");
});

test("each export route detects drift, flattening, missing references and reordered repeated uses", () => {
  const changes = [
    ["destination", "Review.fcpbundle", "Other.fcpbundle"], ["event", "Research", "Other"],
    ["project", 'name="P"', 'name="Other"'], ["width", "1920", "1280"], ["height", "1080", "720"],
    ["frames", "680/24s", "679/24s"], ["fps", "1/24s", "1/25s"],
    ["source", "toy-source-S.mov", "render.mov"], ["sourceIn", "96/24s", "97/24s"],
    ["sourceOut", 'duration="40/24s"', 'duration="39/24s"'], ["offsets", 'offset="80/24s"', 'offset="81/24s"'],
    ["audio", 'hasVideo="1"', 'hasVideo="1" hasAudio="1"'],
    ["order", /(<asset-clip name="o1".*\/>)\s*(<asset-clip name="o2".*\/>)/, "$2$1"],
    ["order", /<spine>.*<\/spine>/s, '<spine><asset-clip name="flat" ref="S" start="0/24s" offset="0/24s" duration="680/24s"/></spine>'],
  ];
  for (const route of ["closed-cli", "gui-xml"]) {
    for (const [field, from, to] of changes) {
      const result = observe(route, { xml: xml.replace(from, to), closed: true });
      assert.equal(result.fields[field], "mismatch", field);
    }
    for (const bad of [xml.replace('ref="S"', 'ref="missing"'), xml.replace("original-media", "proxy-media"),
      xml.replace("</spine>", "<gap/></spine>"), "<broken"]) {
      assert.equal(observe(route, { xml: bad, closed: true }).fields.source, "unknown");
    }
  }
});

test("a receipt, active sequence label, AX title or pasteboard cannot prove import or original media", () => {
  for (const route of ["share", "extension", "ax", "pasteboard"]) {
    const result = observe(route, { ...expected, xml, accepted: true, active: true });
    assert.equal(result.terminal, false);
    assert.equal(result.fields.sequence, route === "extension" ? "match" : "unknown");
    assert.equal(result.fields.project, route === "ax" ? "match" : "unknown");
    assert.equal(result.fields.sourceDigest, "unknown");
    assert.equal(result.fields.order, "unknown");
    assert.equal(result.active, "unknown");
  }
  assert.equal(observe("extension", { sequence: "other" }).fields.sequence, "mismatch");
  for (const stale of [{ operation: "other" }, { attempt: "a2" }, { sample: 1 }]) {
    for (const route of ["share", "gui-xml", "extension", "synthetic-witness"]) {
      const result = observe(route, { xml, ...expected, ...stale });
      assert.equal(result.freshness, "mismatch");
      assert.ok(Object.values(result.fields).every(value => value === "unknown"));
    }
  }
});

test("independent toy witness distinguishes delayed target and unrelated changes from missing coverage", () => {
  const witness = { route: "synthetic-witness", ...envelope, ...expected,
    sourceDigest: manifest.occurrences[0].sourceDigest };
  const before = { ...expected, revision: "prior" };
  const records = [{ ...witness, sample: 1, revision: "prior" }, witness, { ...witness, sample: 3 }];
  const run = rows => history(before, expected, { ...envelope, route: "synthetic-witness" }, rows);
  assert.deepEqual(run(records).map(r => r.fields.revision), ["match", "match", "match"]);
  assert.equal(run(records)[1].active, "match");
  for (const key of ["destination", "event", "project", "sequence", "revision", "unrelated", "sourceDigest", "offline"]) {
    const changed = structuredClone(records);
    changed[2][key] = key === "offline" ? true : key === "sourceDigest" ? "b".repeat(64) : "legacy";
    assert.equal(run(changed)[2].fields[key], "mismatch", key);
    delete changed[2][key];
    assert.equal(run(changed)[2].fields[key], "unknown", key);
  }
  assert.equal(run(records.slice(0, 2))[2].fields.revision, "unknown");
  assert.equal(run([...records, records[2]])[2].fields.revision, "unknown");
});

test("separate export polls expose delayed content drift even when the target label remains unchanged", () => {
  const rows = [1, 2, 3].map(sample => ({
    route: "gui-xml", ...envelope, sample, xml: sample === 3 ? xml.replace("96/24s", "97/24s") : xml,
  }));
  const results = history(expected, expected, { ...envelope, route: "gui-xml" }, rows);
  assert.deepEqual(results.map(r => r.fields.sourceIn), ["match", "match", "mismatch"]);
  assert.ok(results.every(r => r.fields.project === "match" && r.fields.revision === "unknown"));
  rows[2].route = "closed-cli";
  rows[2].closed = true;
  assert.equal(history(expected, expected, { ...envelope, route: "gui-xml" }, rows)[2].fields.sourceIn, "unknown");
});

test("direct comparisons require a known, explicitly bound observation route", () => {
  const row = { ...envelope, ...expected, route: "synthetic-witness" };
  for (const route of ["gui-xml", "closed-cli", "ax", "extension", "pasteboard", "share"]) {
    const result = compare(expected, { ...envelope, route }, row);
    assert.equal(result.freshness, "mismatch");
    assert.equal(result.active, "unknown");
    assert.ok(Object.values(result.fields).every(status => status === "unknown"));
  }
  for (const binding of [envelope, null, { ...envelope, route: "unsupported" }]) {
    const result = compare(expected, binding, row);
    assert.equal(result.freshness, "unknown");
    assert.equal(result.active, "unknown");
  }
  const binding = { ...envelope, route: "synthetic-witness" };
  assert.equal(compare(expected, binding, row).active, "match");
  assert.equal(history(expected, expected, binding, [null, row])[1].active, "match");
});

test("unsupported clip ranges never earn export field matches", () => {
  for (const route of ["closed-cli", "gui-xml"]) {
    for (const invalid of [
      xml.replace("808/24s", "1/24s"),
      xml.replace("808/24s", "807/24s"),
      xml.replace("768/24s", "769/24s"),
      xml.replace('duration="40/24s"', 'duration="0/24s"'),
      xml.replace("768/24s", "9007199254740991/24s"),
    ]) {
      const result = observe(route, { closed: true, xml: invalid });
      assert.equal(result.fields.sourceOut, "unknown");
      assert.equal(result.observed.sourceOut, null);
    }
    assert.equal(observe(route, { closed: true, xml }).fields.sourceOut, "match");
  }
});

test("identity normalization cannot silently erase a different project label", () => {
  const project = " P ";
  assert.notEqual(observe("ax", { project }).fields.project, "match");
  assert.notEqual(observe("synthetic-witness", { ...expected, project }).active, "match");
  assert.notEqual(observe("gui-xml", { xml: xml.replace('name="P"', 'name=" P "') }).fields.project, "match");
  for (const binding of [null, { ...envelope, route: "gui-xml", sample: 0 }]) {
    const rows = [{ ...envelope, route: "gui-xml", sample: 1, xml }];
    assert.ok(history(expected, expected, binding, rows).every(r => r.freshness === "unknown"));
  }
});

for (const route of ["closed-cli", "gui-xml"]) {
  for (const [element, key, value] of [
    ["project", "name", "P"],
    ["asset-clip", "ref", "S"],
    ["media-rep", "src", "file:///fixtures/toy-source-S.mov"],
  ]) {
    test(`${route} rejects a ${key} child in place of the ${element} attribute`, () => {
      const opening = xml.match(new RegExp(`<${element} [^>]*>`))[0];
      const child = `<${key}>${value}</${key}>`;
      for (const tag of [opening.replace(` ${key}="${value}"`, ""), opening]) {
        const replacement = tag.endsWith("/>")
          ? tag.slice(0, -2) + ">" + child + `</${element}>`
          : tag + child;
        const result = observe(route, { closed: true, xml: xml.replace(opening, replacement) });
        assert.ok(Object.values(result.fields).every(status => status === "unknown"));
      }
    });
  }
}
