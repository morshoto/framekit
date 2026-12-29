import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const blocked = { integrity: "BLOCKED" };

// The reviewer receipt pin must come from an independent record. Checking
// integrity neither scores the edits nor transfers consent to another build.
export function verifyReceipt(directory, bytes, pins) {
  try {
    if (digest(bytes) !== pins.receipt) return blocked;
    const { commit, tree, archive, cases, receipts } = JSON.parse(bytes);
    if (commit !== pins.commit || tree !== pins.tree || archive !== pins.sha256 ||
        ![commit, tree].every(id => typeof id === "string" && /^[a-f0-9]{40}$/.test(id)) ||
        typeof archive !== "string" || !/^[a-f0-9]{64}$/.test(archive)) return blocked;
    if (!Array.isArray(cases) || cases.length !== 4 ||
        ![1, 2, 3, 4].every(slot => cases.some(item => item.slot === slot &&
          Array.isArray(item.votes) && item.votes.length === 2 &&
          [1, 2].every(id => item.votes.some(vote => vote.reviewer === id))))) return blocked;
    if (!receipts || typeof receipts !== "object" || Array.isArray(receipts)) return blocked;
    const entries = Object.entries(receipts);
    if (!entries.length) return blocked;
    const root = realpathSync(directory);
    for (const [name, hash] of entries) {
      const parts = name.split("/");
      if (parts.some(part => !part || part === "." || part === ".." || /[\\:]/.test(part))) return blocked;
      const file = join(root, ...parts);
      if (realpathSync(file) !== file || !lstatSync(file).isFile() ||
          digest(readFileSync(file)) !== hash) return blocked;
    }
    return { integrity: "PASS", cases: cases.length, files: entries.length };
  } catch {
    return blocked;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , directory, receipt, pins] = process.argv;
  let result = blocked;
  try {
    result = verifyReceipt(directory, readFileSync(receipt), JSON.parse(readFileSync(pins, "utf8")));
  } catch {
    // Never print sensitive paths or evaluator content.
  }
  console.log(JSON.stringify(result));
  if (result.integrity !== "PASS") process.exitCode = 1;
}
