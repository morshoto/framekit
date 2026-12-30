import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import {
  CANONICAL_DOCS,
  findBrokenMarkdownLinks,
  findDocsComponentStructureErrors,
  findNonCanonicalDocs,
  readDocsComponentPaths,
} from "../../../scripts/check-docs.mjs";

test("Docs component files live inside component folders", async () => {
  const paths = await readDocsComponentPaths(resolve("."));
  assert.deepEqual(findDocsComponentStructureErrors(paths), []);
});

test("Docs component folders require separate source, index, styles, story, and test files", () => {
  const components = "apps/docs/src/components";
  const folder = `${components}/Button`;
  const valid = ["index.ts", "Button.tsx", "Button.module.scss", "Button.stories.tsx", "Button.test.tsx"]
    .map((file) => `${folder}/${file}`);

  assert.deepEqual(findDocsComponentStructureErrors(valid), []);
  assert.deepEqual(findDocsComponentStructureErrors([
    ...valid.filter((file) => file !== `${folder}/Button.tsx`),
    `${folder}/Button.motion.spec.tsx`,
    `${folder}/index.tsx`,
    `${components}/Loose.tsx`,
    `${components}/Panel/nested/Panel.tsx`,
  ]), [
    `${folder} is missing component *.tsx`,
    `${components}/Panel is missing index.ts, *.module.scss, *.stories.tsx, *.test.tsx, component *.tsx`,
    `move ${components}/Loose.tsx into a component folder`,
  ]);
});

test("the docs allowlist contains the five canonical documents", () => {
  assert.deepEqual(CANONICAL_DOCS, [
    "docs/README.md",
    "docs/architecture.md",
    "docs/getting-started.md",
    "docs/testing.md",
    "docs/release.md",
  ]);
});

test("the issue 676 decision is permitted without opening the docs tree", () => {
  assert.deepEqual(
    findNonCanonicalDocs([
      "docs/adr/0676-native-recovery.md",
      "docs/adr/0940-telemetry-architecture-and-privacy.md",
      "docs/adr/other.md",
    ]),
    ["docs/adr/other.md"],
  );
});

test("the docs tree rejects retired files and directories", () => {
  assert.deepEqual(
    findNonCanonicalDocs([
      ...CANONICAL_DOCS,
      "docs/adr/0001-decision.md",
      "docs/legacy/",
    ]),
    ["docs/adr/0001-decision.md", "docs/legacy/"],
  );
});

test("internal links resolve paths, directories, and heading fragments", () => {
  const files = new Map([
    ["README.md", "# Project\n\n[Architecture](docs/architecture.md#boundaries)"],
    ["docs/README.md", "# Docs\n"],
    ["docs/architecture.md", "# Boundaries\n\n[Docs](./)"],
  ]);

  assert.deepEqual(findBrokenMarkdownLinks(files), []);
});

test("heading fragments retain inline code but ignore fenced examples", () => {
  const files = new Map([
    ["README.md", "[Tests](docs/testing.md#run-pnpm-run-test)\n[Example](docs/testing.md#hidden-example)"],
    ["docs/testing.md", "# Run `pnpm run test`\n\n```md\n# Hidden example\n```\n"],
  ]);

  assert.deepEqual(findBrokenMarkdownLinks(files), [
    "README.md:2 links to missing heading #hidden-example in docs/testing.md",
  ]);
});

test("internal link checks report missing files and fragments", () => {
  const files = new Map([
    ["README.md", "[Missing](docs/retired.md)\n[Anchor](docs/architecture.md#missing)"],
    ["docs/architecture.md", "# Current\n"],
  ]);

  assert.deepEqual(findBrokenMarkdownLinks(files), [
    "README.md:1 links to missing target docs/retired.md",
    "README.md:2 links to missing heading #missing in docs/architecture.md",
  ]);
});

test("internal links can target tracked assets and directories", () => {
  const files = new Map([[
    "README.md",
    "[Image](assets/framekit.png)\n[Examples](docs/examples/)",
  ]]);

  assert.deepEqual(
    findBrokenMarkdownLinks(files, ["README.md", "assets/framekit.png", "docs/examples/demo.md"]),
    [],
  );
});

test("link checks ignore code examples and external URLs", () => {
  const files = new Map([
    [
      "README.md",
      [
        "[External](https://example.com/retired.md)",
        "`[inline](docs/missing.md)`",
        "```md",
        "[example](docs/missing.md)",
        "```",
      ].join("\n"),
    ],
  ]);

  assert.deepEqual(findBrokenMarkdownLinks(files), []);
});

test("canonical docs retain architecture and safety boundaries", async () => {
  const architecture = await readFile(resolve("docs/architecture.md"), "utf8");

  for (const requirement of [
    "packages/runtime",
    "apps/mcp-server",
    "Timeline IR",
    "TimelineTarget",
    "frameDuration",
    "read-after-write",
    "provider and backend provenance",
    "metadata-only",
    "canonical timeline",
    "fail closed",
    "EditingSession",
    "headed-native fallback",
    "exact-target readback",
    "Undo",
    "FCPXML editing is an explicit artifact operation",
  ]) {
    const pattern = requirement
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+");
    assert.match(architecture, new RegExp(pattern, "i"));
  }
});

test("canonical docs keep setup, test, and release commands discoverable", async () => {
  const [gettingStarted, testing, release] = await Promise.all([
    readFile(resolve("docs/getting-started.md"), "utf8"),
    readFile(resolve("docs/testing.md"), "utf8"),
    readFile(resolve("docs/release.md"), "utf8"),
  ]);

  assert.match(gettingStarted, /codex plugin marketplace add morshoto\/framekit/);
  assert.match(gettingStarted, /FRAMEKIT_EDITOR/);
  assert.match(gettingStarted, /FRAMEKIT_FCPXML_PATH/);
  assert.match(gettingStarted, /FRAMEKIT_FINAL_CUT_SOCKET/);
  assert.match(gettingStarted, /^### Optional analysis providers$/m);
  assert.match(gettingStarted, /^### CLI entrypoint resolution$/m);
  assert.match(gettingStarted, /bin\/framekit\.mjs[\s\S]*apps\/cli\/src\/main\.ts[\s\S]*dist-package\/apps\/cli\/src\/main\.js/);
  assert.ok(gettingStarted.includes("private\nimplementation subpaths"));
  assert.match(testing, /pnpm run check:docs/);
  assert.match(testing, /deterministic[\s\S]*FCPXML artifact[\s\S]*metadata-only[\s\S]*canonical-live[\s\S]*headed-native/i);
  assert.match(testing, /does not run headed UI mutations by default/i);
  assert.match(release, /Trusted Publishing/);
  assert.match(release, /checksum/);
  assert.match(release, /verify-release-provenance/);
});

test("both README entry points lead to the verified example and onboarding", async () => {
  for (const file of ["README.md", "README.ja.md"]) {
    const text = await readFile(file, "utf8");
    const tutorial = text.indexOf("./apps/docs/content/docs/en/your-first-video.mdx");
    const setup = text.indexOf("./CONTRIBUTING.md");
    assert.ok(tutorial >= 0 && setup > tutorial, `${file}: tutorial precedes contributor setup`);
    assert.match(text, /\.\/apps\/docs\/public\/images\/first-video-cc0-output\.png/);
    assert.match(text, /v0\.2\.6/);
    assert.match(text, /\[[^\]]*Star[^\]]*\]\(https:\/\/github\.com\/morshoto\/framekit\)/);
    assert.match(text, /codex plugin marketplace add morshoto\/framekit/);
  }
});

for (const file of ["README.md", "README.ja.md"]) {
  test(`${file} shows the source, result and approval prompt before setup`, async () => {
    const text = await readFile(file, "utf8");
    const intro = text.split("codex plugin marketplace add")[0];
    const study = intro.indexOf("](./.github/media/open-with-the-pour.webp)");
    const example = intro.indexOf("<details>");
    assert.ok(study >= 0 && study < example, "show the film before the expandable walkthrough");
    assert.match(intro.slice(0, example), /Shokuiku Cuisine.*creativecommons\.org\/licenses\/by\/3\.0/);
    assert.match(intro, /commons\.wikimedia\.org\/wiki\/File:Sample_Flash_Animation\.webm/);
    assert.match(intro, /!\[[^\]]+\]\(\.\/apps\/docs\/public\/images\/first-video-cc0-output\.png\)/);
    assert.match(intro, /\/images\/first-video-cc0-output\.mp4/);
    assert.match(intro, /^> .*?(?:approv|承認).*MP4.*FCPXML/m);
    assert.equal(text.split("https://github.com/morshoto/framekit/issues/1236").length, 2);
  });

  test(`${file} links release evidence for its pinned headless server`, async () => {
    const text = await readFile(file, "utf8");
    const pin = text.match(/npx -y @morshoto\/framekit@(\d+\.\d+\.\d+) mcp --headless/);
    assert.ok(pin);
    assert.ok(text.includes(`https://github.com/morshoto/framekit/releases/tag/v${pin[1]}`));
    assert.match(text, /Workflow Extension/);
    assert.match(text, /docs\/architecture\.md#headless-and-native-editing/);
  });
}

test("awesome-mcp-servers patch adds one local server in repository order", async () => {
  const patch = await readFile("scripts/release/awesome-mcp-servers.patch", "utf8");
  const lines = patch.trimEnd().split("\n");
  assert.deepEqual(lines.filter(line => line.startsWith("diff --git ")), [
    "diff --git a/README.md b/README.md",
  ]);
  const entries = lines.slice(lines.findIndex(line => line.startsWith("@@ ")) + 1)
    .filter(line => /^[+-]/.test(line));
  assert.equal(entries.length, 1);
  const [entry] = entries;
  const { repository } = JSON.parse(await readFile("package.json", "utf8"));
  const url = repository.url.replace(/^git\+|\.git$/g, "");
  const name = new URL(url).pathname.slice(1);
  assert.ok(entry.startsWith(`+- [${name}](${url}) 📇 🏠 - `));
  const listing = `https://glama.ai/mcp/servers/${name}`;
  assert.ok(entry.endsWith(`[![${name} MCP server](${listing}/badges/score.svg)](${listing})`));
  const index = lines.indexOf(entry);
  const neighbor = offset => lines[index + offset].match(/^ - \[([^\]]+)\]/)[1];
  assert.ok(neighbor(-1).localeCompare(name) < 0);
  assert.ok(neighbor(1).localeCompare(name) > 0);
});

const launchKit = ".github/growth/launch.md";

test("launch links reuse the reviewed sample, release and reporting guide", async () => {
  const kit = await readFile(launchKit, "utf8");
  const destinations = new Set(Array.from(kit.matchAll(/\]\(([^)\s]+)\)/g), match => match[1]));
  for (const link of [
    "https://commons.wikimedia.org/wiki/File:Brewing_Coffee_with_Moka_Alessi_and_Peugeot_Bresil_Mill_-_ASMR_Coffee_Making.webm",
    "https://creativecommons.org/licenses/by/3.0/",
    "https://github.com/morshoto/framekit/releases/tag/v0.3.4",
    "https://morshoto.github.io/framekit/en/docs/troubleshooting/",
    "./reporting.md",
  ]) {
    assert.ok(destinations.has(link), link);
  }
  assert.match(kit, /Shokuiku Cuisine/);
  assert.match(kit, /Framekit-V3-1-Motion-Test\.mp4/);
  assert.doesNotMatch(kit, /stick figure|棒人間|first-video-cc0|Sample_Flash_Animation/i);
  for (const language of ["en", "ja"]) {
    const file = `first-light.${language}.vtt`;
    assert.ok(destinations.has(`./${file}`));
    const captions = await readFile(`.github/growth/${file}`, "utf8");
    const [header, ...cues] = captions.trim().split(/\n\n/);
    assert.equal(header, "WEBVTT");
    const cuts = ["00.000", "02.750", "05.000", "08.250", "12.000"];
    assert.equal(cues.length, cuts.length - 1);
    for (const [index, cue] of cues.entries()) {
      const [timing, ...lines] = cue.split("\n");
      assert.equal(timing, `00:00:${cuts[index]} --> 00:00:${cuts[index + 1]}`);
      assert.match(lines.join(""), language === "ja" ? /[一-龯ぁ-んァ-ン]/ : /[a-z]/i);
    }
  }
});

test("each outreach log entry points to bilingual, disclosed copy", async () => {
  const kit = await readFile(launchKit, "utf8");
  const rows = kit.split("\n").filter(line => line.startsWith("| ["));
  const sections = kit.split(/^### /m);
  for (const venue of ["X", "r/mcp", "Show HN", "r/finalcutpro"]) {
    const row = rows.find(line => line.startsWith(`| [${venue}](#`));
    assert.ok(row, venue);
    const cells = row.split("|").slice(1, -1);
    assert.equal(cells.length, 8);
    assert.match(cells[6], /Day 7|\d{4}-\d{2}-\d{2}/);
    assert.match(cells[7], /Day 30|\d{4}-\d{2}-\d{2}/);
    assert.ok(cells.every(cell => cell.trim()), venue);
    const anchor = cells[0].match(/\(#([\w-]+)\)/)?.[1];
    const draft = sections.find(section =>
      section.split("\n")[0].toLowerCase().replaceAll(" ", "-") === anchor);
    assert.ok(draft, anchor);
    assert.match(draft, /^EN: .*?(?:coffee|pour)/im);
    assert.match(draft, /^JA: .*?コーヒー/m);
    assert.match(draft, /^EN: .*maintain Framekit/m);
    assert.match(draft, /^JA: .*Framekit.*開発/m);
  }
});

test("Both READMEs and the docs index lead to the matching trademark guidance", async () => {
  for (const [file, target] of [
    ["README.md", "./TRADEMARKS.md#english"],
    ["README.ja.md", "./TRADEMARKS.md#日本語"],
    ["docs/README.md", "../TRADEMARKS.md"],
  ]) {
    assert.ok((await readFile(file, "utf8")).includes(`](${target})`), file);
  }
});

test("Trademark guidance distinguishes forks and compatibility in both languages", async () => {
  const policy = await readFile("TRADEMARKS.md", "utf8");
  const [english, japanese] = policy.split("## 日本語");
  assert.match(english, /^## English$/m);
  assert.match(english, /compatible with Framekit/);
  assert.match(english, /unofficial fork/);
  assert.match(japanese, /Framekit と互換性/);
  assert.match(japanese, /非公式フォーク/);
  for (const label of ["open an issue", "新しい Issue"]) {
    assert.ok(policy.includes(`[${label}](https://github.com/morshoto/framekit/issues/new/choose)`));
  }
});

test("Distribution references match the package and link to the official Registry listing", async () => {
  const policy = await readFile("TRADEMARKS.md", "utf8");
  const { name, mcpName, repository } = JSON.parse(await readFile("package.json", "utf8"));
  const upstream = repository.url.replace(/\.git$/, "");
  assert.ok(policy.includes(`](${upstream}/releases)`));
  assert.ok(policy.includes(`](https://www.npmjs.com/package/${name})`));
  const listing = policy.split("\n").find(line => line.includes(mcpName));
  const lookup = `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(mcpName)}/versions/latest`;
  assert.ok(listing?.includes(`[${mcpName}](${lookup})`));
  assert.doesNotMatch(listing, /pending|未掲載/i);
});
