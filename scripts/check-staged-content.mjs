import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const maxScannableBytes = 5 * 1024 * 1024;

const privatePathRoots = ["Users", "home", "private", "var/folders"].join("|");
const sensitiveCredentialNames = ["api[-_ ]?key", "access[-_ ]?token", "password", "secret", "authorization"];
const sensitiveCredentialPattern = `(?:${sensitiveCredentialNames.join("|")})`;
const sensitiveEnvironmentPattern = "(?:API[-_ ]?KEY|ACCESS[-_ ]?TOKEN|PASSWORD|SECRET|AUTHORIZATION)";

const contentRules = [
  {
    category: "user-specific path",
    pattern: new RegExp(
      `(?:^|[\\s"'\`(=])(?:file://)?/(?:${privatePathRoots})(?:[/\\\\])\\S+`,
      "i",
    ),
  },
  {
    category: "user-specific path",
    pattern: new RegExp(
      `(?:^|[\\s"'\`(=])[A-Za-z]:[/\\\\](?:${privatePathRoots})(?:[/\\\\])\\S+`,
      "i",
    ),
  },
  {
    category: "credential",
    pattern: new RegExp(`${sensitiveCredentialPattern}\\s*[:=]\\s*[^\\s"'\`]+`, "i"),
  },
  {
    category: "credential",
    pattern: new RegExp(
      `(?:^|\\b(?:export|set)\\s+|--env\\s+|--?[A-Za-z0-9_-]+[=\\s]+)${sensitiveEnvironmentPattern}(?:=|\\s+)\\S+`,
      "i",
    ),
  },
  {
    category: "credential",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  },
  {
    category: "credential",
    pattern: /-----BEGIN [A-Z ]+ PRIVATE KEY-----/,
  },
  {
    category: "credential",
    pattern: /\b(?:ghp_|github_pat_|glpat-|xox[abprs]-|AKIA[0-9A-Z]{16}|sk-)[A-Za-z0-9._~-]{8,}/,
  },
  {
    category: "diagnostic dump",
    pattern: new RegExp(
      "\\b(?:crash\\s+dump|stack\\s+trace|panic\\s+trace|raw\\s+diagnostics?)\\b",
      "i",
    ),
  },
];

const pathRules = [
  {
    category: "credential file",
    pattern: new RegExp(
      "(?:^|/)(?:(?:credentials?|secrets?)(?:[._-].*)?|id_(?:rsa|dsa|ecdsa|ed25519)|\\.env(?:\\.(?!example$|sample$|template$).*)?|[^/]+\\.(?:pem|key|p12|pfx|mobileprovision))$",
      "i",
    ),
  },
  {
    category: "private media file",
    pattern: /\.(?:mov|mp4|m4v|avi|mkv|webm|mxf|wav|mp3|aac|flac|aiff|caf|m4a|fcpbundle)$/i,
  },
  {
    category: "diagnostic dump file",
    pattern: /(?:^|\/)(?:crash|panic)[^/]*\.(?:log|ips|dmp|core|crash)$/i,
  },
];

export function scanText(text, filePath = "<text>") {
  const lines = String(text).split(/\r?\n/).map((line, index) => ({ text: line, line: index + 1 }));
  return scanLines(lines, filePath);
}

const diffArgs = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--find-renames"];
const batchBytes = 16 * 1024 * 1024;

function stagedEntries(cwd) {
  const fields = runGit(cwd, [...diffArgs, "--raw", "--no-abbrev", "-z", "--diff-filter=d", "--"])
    .toString("utf8").split("\0");
  const entries = [];
  for (let i = 0; i < fields.length - 1;) {
    const [, mode, , oid, status] = fields[i++].split(" ");
    if (status.startsWith("R")) i++;
    const path = fields[i++];
    if (!path || !/^[AMRT]/.test(status)) throw new Error("Unexpected staged Git entry");
    entries.push({ path, mode, oid, status: status[0] });
  }
  return entries;
}

export function stagedPaths(cwd = process.cwd()) {
  return stagedEntries(cwd).map(entry => entry.path);
}

// Check sizes before reading any bytes, then cap each batch independently.
function* stagedBlobs(cwd, entries, findings) {
  if (!entries.length) return;
  const input = entries.map(entry => entry.oid + "\n").join("");
  const headers = runGit(cwd, ["cat-file", "--batch-check"], { input }).toString().split("\n");
  let batch = [], bytes = 0;
  for (const [i, entry] of entries.entries()) {
    const [oid, type, length] = headers[i].split(" ");
    const size = Number(length);
    if (oid !== entry.oid || type !== "blob" || !Number.isSafeInteger(size) || size < 0) {
      throw new Error("Invalid staged blob metadata");
    }
    if (size > maxScannableBytes) {
      findings.push({ path: entry.path, category: "staged content too large to scan" });
      continue;
    }
    const header = headers[i] + "\n";
    const recordBytes = header.length + size + 1;
    if (bytes + recordBytes > batchBytes) {
      yield* readBatch(cwd, batch);
      batch = [];
      bytes = 0;
    }
    batch.push({ entry, header, size });
    bytes += recordBytes;
  }
  if (batch.length) yield* readBatch(cwd, batch);
}

function* readBatch(cwd, batch) {
  const input = batch.map(({ entry }) => entry.oid + "\n").join("");
  const data = runGit(cwd, ["cat-file", "--batch"], { input, maxBuffer: batchBytes });
  let offset = 0;
  for (const { entry, header, size } of batch) {
    const start = offset + header.length;
    if (data.toString("ascii", offset, start) !== header || data[start + size] !== 10) {
      throw new Error("Incomplete staged blob");
    }
    yield { entry, content: data.subarray(start, start + size) };
    offset = start + size + 1;
  }
}

export function scanStagedContent(cwd = process.cwd()) {
  const entries = stagedEntries(cwd);
  const findings = entries.flatMap(entry => scanPath(entry.path));
  const blobs = entries.filter(entry => entry.mode !== "160000");
  for (const { entry, content } of stagedBlobs(cwd, blobs, findings)) {
    if (content.includes(0)) {
      findings.push({ path: entry.path, category: "binary staged content" });
    } else if (entry.status === "A" || entry.status === "T") {
      findings.push(...scanText(content.toString("utf8"), entry.path));
    }
  }

  // Git emits the raw records and patches in the same order. Keep gitlinks
  // in this list for alignment and never parse a quoted filename from a patch.
  const changed = entries.filter(entry => entry.status === "M" || entry.status === "R");
  if (changed.length && !findings.some(f => f.category === "staged content too large to scan")) {
    const diff = runGit(cwd, [...diffArgs, "--diff-filter=MR", "--patch", "--text", "--no-color",
      "--submodule=short", "--unified=0", "--output-indicator-new=+", "--output-indicator-old=-",
      "--output-indicator-context= ", "--"], { maxBuffer: 64 * 1024 * 1024 });
    const patches = diff.toString("utf8").split(/^diff --git /m).slice(1);
    if (patches.length !== changed.length) throw new Error("Unexpected staged patch count");
    for (const [i, entry] of changed.entries()) {
      if (entry.mode !== "160000") findings.push(...scanLines(stagedAdditions(patches[i]), entry.path));
    }
  }
  return findings;
}

function stagedAdditions(diff) {
  const lines = [];
  let nextLine;
  let inHunk = false;

  for (const line of diff.split("\n")) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      nextLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || nextLine === undefined) continue;
    if (line.startsWith("+")) {
      lines.push({ text: line.slice(1), line: nextLine });
      nextLine += 1;
    } else if (line.startsWith("-")) {
      continue;
    } else if (!line.startsWith("\\")) {
      nextLine += 1;
    }
  }
  return lines;
}

function scanPath(filePath) {
  return pathRules
    .filter(({ pattern }) => pattern.test(filePath))
    .map(({ category }) => ({ path: filePath, category }));
}

function scanLines(lines, filePath) {
  const findings = [];
  for (const { text, line } of lines) {
    const categories = new Set();
    for (const { category, pattern } of contentRules) {
      if (pattern.test(text) && !categories.has(category)) {
        categories.add(category);
        findings.push({ path: filePath, line, category });
      }
    }
  }
  return findings;
}

function runGit(cwd, args, options = {}) {
  const { env, ...childOptions } = options;
  return execFileSync("git", args, {
    ...childOptions,
    cwd,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_INDEX_FILE: resolve(cwd) === process.cwd() ? process.env.GIT_INDEX_FILE : undefined,
      GIT_NO_LAZY_FETCH: "1",
      GIT_WORK_TREE: undefined,
      ...env,
    },
  });
}

export function checkStagedContent() {
  const findings = scanStagedContent();
  if (findings.length === 0) return true;

  process.stderr.write("Framekit staged-content check failed; sanitize the staged commit payload before committing.\n");
  for (const finding of findings) {
    const location = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
    process.stderr.write(`- ${location}: ${finding.category}\n`);
  }
  process.stderr.write("No matched content is printed. Remove or sanitize the affected content, then stage it again.\n");
  return false;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!checkStagedContent()) process.exitCode = 1;
}
