import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const json = value => JSON.stringify(value, null, 2) + "\n";
const read = path => JSON.parse(readFileSync(path, "utf8"));

export function inspectText(text) {
  if (/\0|\/(?:Users|home|private\/var|var\/folders)\/|[A-Z]:[\\/]Users[\\/]|gh[pousr]_[\w]{30,}|github_pat_|-----BEGIN [^\n]*PRIVATE KEY-----|(?:AWS_SECRET_ACCESS_KEY|_authToken|api_key)\s*[:=]\s*["']?[\w-]{6,}|sk-(?:ant-|proj-)?[\w-]{24,}/i.test(text)) {
    throw new Error("Unsafe bundle content");
  }
}

function dependencies(inputs) {
  const packages = new Map();
  for (const input of Object.keys(inputs)) {
    const parts = input.split("node_modules/");
    if (parts.length === 1) continue;
    const path = parts.pop();
    const root = parts.join("node_modules/") + "node_modules/" +
      path.split("/").slice(0, path.startsWith("@") ? 2 : 1).join("/");
    const { name, version, license } = read(join(root, "package.json"));
    const id = name + "@" + version;
    if (packages.has(id)) continue;
    const files = readdirSync(root).sort();
    const file = files.find(name => /^licen[sc]e(\.(md|txt))?$/i.test(name));
    // These MIT tarballs provide only the license identifier and attribution.
    const attribution = {
      "@nodable/entities@3.1.0": "Copyright (c) 2026 Nodable",
      "dfa@2.0.0": "Copyright (c) Devon Govett",
    }[id];
    if (!file && attribution && license === "MIT") {
      packages.set(id, readFileSync("node_modules/fontkit/LICENSE", "utf8")
        .replace(/^Copyright.*$/m, attribution));
      continue;
    }
    if (!file || !["MIT", "Apache-2.0", "ISC", "BSD-3-Clause", "BSD-2-Clause"].includes(license)) {
      throw new Error("Review redistribution terms for " + id);
    }
    const notices = files.filter(name => /^notice(\.(md|txt))?$/i.test(name));
    packages.set(id, [file, ...notices].map(name => readFileSync(join(root, name), "utf8")).join("\n"));
  }
  return [...packages.keys()].sort().map(id => id + "\n" + packages.get(id)).join("\n\n");
}

export function verifyDependencyNotices(inputs, actual) {
  if (!actual || actual !== dependencies(inputs)) {
    throw new Error("MCPB: THIRD-PARTY-NOTICES.txt differs from bundled dependencies");
  }
}

export async function buildBundle(directory) {
  const { name, version, engines, license } = read("package.json");
  const identity = read("dist-package/apps/mcp-server/src/build-identity.json");
  if (identity.version !== version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid build version");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (identity.commit !== commit) throw new Error("MCPB: rebuild package for " + commit);
  if (!license) throw new Error("MCPB: missing root license");
  const result = await build({
    entryPoints: ["scripts/mcpb/start.mjs"], bundle: true, write: false, metafile: true,
    platform: "node", format: "esm", target: "node20", charset: "utf8",
    // Inline unicode-properties data instead of depending on a sibling binary trie.
    plugins: [{ name: "inline-trie", setup(context) {
      context.onResolve({ filter: /^#binary-trie$/ }, ({ resolveDir }) =>
        ({ path: join(resolveDir, "binaryTrie.browser.js") }));
    } }],
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  });
  const manifest = {
    manifest_version: "0.3", name: "framekit", display_name: "Framekit", version, license,
    homepage: "https://github.com/morshoto/framekit/tree/" + commit,
    description: "Headless editing. Review each tool request. Reads local files, writes project state and exports, and runs FFmpeg and ffprobe. No native Final Cut writes.",
    author: { name: "Framekit contributors" },
    tools_generated: true,
    compatibility: { platforms: ["darwin"], runtimes: engines },
    server: {
      type: "node", entry_point: "server/main.mjs",
      mcp_config: {
        command: "node", args: ["${__dirname}/server/main.mjs"],
        env: {
          FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1",
          FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_AUTO_CONNECT: "0",
        },
      },
    },
  };
  const entries = {
    LICENSE: readFileSync("LICENSE", "utf8"),
    NOTICE: readFileSync("NOTICE", "utf8"),
    "manifest.json": json(manifest),
    "server/main.mjs": result.outputFiles[0].text,
    "server/build-identity.json": json(identity),
    "server/package.json": json({ name, version, engines, license, type: "module" }),
    "THIRD-PARTY-NOTICES.txt": dependencies(result.metafile.inputs),
  };
  for (const text of Object.values(entries)) inspectText(text);
  mkdirSync(directory, { recursive: true });
  const filename = `framekit-${version}.mcpb`;
  const target = join(directory, filename);
  // Stored entries avoid host zlib differences. ZipInfo fixes timestamps and permissions.
  execFileSync("python3", ["-c", `
import json, sys, zipfile
entries = json.load(sys.stdin)
with zipfile.ZipFile(sys.argv[1], "w") as archive:
    for name in sorted(entries):
        archive.writestr(zipfile.ZipInfo(name), entries[name].encode())
`, target], { input: JSON.stringify(entries) });
  const digest = createHash("sha256").update(readFileSync(target)).digest("hex");
  writeFileSync(target + ".sha256", digest + "  " + filename + "\n");
  return { archive: target, inputs: result.metafile.inputs };
}
