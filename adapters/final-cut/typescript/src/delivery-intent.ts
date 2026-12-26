import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalFilePath } from "./destination-fcpxml.js";
import { DeliveryJournal, digest, publishExclusive } from "./delivery-journal.js";
import type { DeliveryBinding } from "./single-use-delivery.js";

function read(root: string, name: string) {
  const path = join(root, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024) throw Error("DELIVERY_INDEX_INVALID");
  return readFileSync(path, "utf8");
}

// The operation is minted by the approval owner, never by a retrying job.
// Its immutable scope excludes only transport IDs. Reapproval of changed
// content or a new epoch requires a new operation and explicit consent.
export function pinIntent(root: string, b: DeliveryBinding, scope: string, create: boolean) {
  const name = "intent-" + digest(b.operationId);
  if (create) {
    // Never recreate a mapping for an operation already consumed by any job.
    for (const entry of readdirSync(root).filter(key => key.startsWith("owner-"))) {
      const previous = JSON.parse(read(root, entry));
      if (previous.operation === digest(b.operationId) && read(root, name) !== previous.scope) {
        throw Error("DELIVERY_INTENT_CONFLICT");
      }
    }
    publishExclusive(root, name, scope);
  }
  if (read(root, name) !== scope) throw Error("DELIVERY_INTENT_CONFLICT");
}

// Only new-library delivery is supported. Reserve the canonical path AND
// parent-object/leaf pair to cover a replaced parent or a renamed directory.
// Claims never expire. A crash between publications may strand the destination
// but can never authorize a second sender.
export function reserveDestination(root: string, b: DeliveryBinding, identity: string, scope: string) {
  const path = canonicalFilePath(b.destinationUrl, true);
  const normalize = (value: string) => value.normalize("NFD").toUpperCase();
  const keys = [digest(normalize(path)), digest(JSON.stringify([b.parentIdentity, normalize(basename(path))]))];
  const job = digest(b.jobId);
  const owner = JSON.stringify({ job, identity, keys, operation: digest(b.operationId), scope });
  // Legacy .4 records do not encode a destination. Preserve status but
  // refuse new dispatch when any previous claim cannot be accounted for.
  const jobs = new Map<string, string[]>();
  for (const entry of readdirSync(root)) {
    if (!/^[a-f0-9]{64}\./.test(entry)) continue;
    const key = entry.slice(0, 64);
    jobs.set(key, [...jobs.get(key) ?? [], entry]);
  }
  for (const [previous, entries] of jobs) {
    const record = JSON.parse(read(root, previous + ".1"));
    if (typeof record.identity !== "string" || !/^[a-f0-9]{64}$/.test(record.identity)) throw Error("DELIVERY_INDEX_INVALID");
    const state = DeliveryJournal.inspect(root, previous, record.identity, entries);
    if (state.index < 4 || state.phase === "rejected-before-dispatch") continue;
    const witness = read(root, "owner-" + previous);
    const saved = JSON.parse(witness);
    if (typeof saved.operation !== "string" || !/^[a-f0-9]{64}$/.test(saved.operation)
      || read(root, "intent-" + saved.operation) !== saved.scope
      || saved.job !== previous || saved.identity !== record.identity || !Array.isArray(saved.keys)
      || saved.keys.length !== 2 || !saved.keys.every((key: string) => /^[a-f0-9]{64}$/.test(key)
        && read(root, "destination-" + key) === witness)) throw Error("DELIVERY_INDEX_INVALID");
  }
  for (const key of keys) {
    const name = "destination-" + key;
    if (!publishExclusive(root, name, owner)) return false;
    if (read(root, name) !== owner) throw Error("DELIVERY_INDEX_INVALID");
  }
  if (!publishExclusive(root, "owner-" + job, owner)) return false;
  if (read(root, "owner-" + job) !== owner) throw Error("DELIVERY_INDEX_INVALID");
  return () => {
    if (read(root, "owner-" + job) !== owner || keys.some(key => read(root, "destination-" + key) !== owner)) {
      throw Error("DELIVERY_INDEX_INVALID");
    }
  };
}
