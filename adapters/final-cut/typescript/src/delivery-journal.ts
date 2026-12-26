import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

const transitions = {
  initial: ["prepared"],
  prepared: ["approved"],
  approved: ["preflight"],
  preflight: ["rejected-before-dispatch", "dispatch-claimed"],
  "rejected-before-dispatch": [],
  "dispatch-claimed": ["possibly-dispatched", "acknowledged"],
  "possibly-dispatched": [],
  acknowledged: ["verification-pending"],
  "verification-pending": ["verified"],
  verified: [],
} as const;
export type Phase = Exclude<keyof typeof transitions, "initial">;
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

interface Checkpoint {
  phase: Phase | "initial";
  index: number;
  checksum: string;
}

export function deliveryRoot(root: string) {
  if (!isAbsolute(root) || root.split("/").some(part => part === "." || part === "..")) throw Error("DELIVERY_STORE_INVALID");
  const checked = root.replace(/\/+$/, "") || "/";
  if (!lstatSync(checked).isDirectory()) throw Error("DELIVERY_STORE_INVALID");
  return checked;
}

/**
 * One trusted, pre-provisioned local directory shared by all cooperating processes.
 * A job owns one immutable chain, even if callers change operation or attempt IDs.
 * Compare against the exact expected encodings, including predecessor and approval.
 * No replacement, lease expiry, lock stealing, cleanup of claims or legacy fallback.
 */
export class DeliveryJournal {
  private readonly prefix: string;
  constructor(private readonly root: string, jobId: string, private readonly identity: string) {
    this.root = deliveryRoot(root);
    this.prefix = digest(jobId) + ".";
  }

  private encode(previous: Checkpoint, phase: Phase) {
    const record = { version: 1, identity: this.identity, index: previous.index + 1, previous: previous.checksum, phase };
    return JSON.stringify({ ...record, checksum: digest(JSON.stringify(record)) });
  }

  read(): Checkpoint {
    return this.readChain(this.prefix);
  }

  // Audit an existing chain without recovering private job identifiers.
  static inspect(root: string, jobHash: string, identity: string, entries: string[]) {
    if (!/^[a-f0-9]{64}$/.test(jobHash)) throw Error("DELIVERY_STORE_INVALID");
    return new DeliveryJournal(root, "", identity).readChain(jobHash + ".", entries);
  }

  private readChain(prefix: string, snapshot?: string[]): Checkpoint {
    let state: Checkpoint = { phase: "initial", index: 0, checksum: "" };
    const entries = (snapshot ?? readdirSync(this.root).filter(name => name.startsWith(prefix))).sort();
    // The acyclic graph has at most seven entries. A hole or stray suffix is corruption.
    for (const name of entries) {
      const path = join(this.root, name);
      const stat = lstatSync(path);
      if (name !== prefix + (state.index + 1) || !stat.isFile() || stat.size > 1024) throw Error("DELIVERY_STORE_INVALID");
      const bytes = readFileSync(path, "utf8");
      const choices: readonly Phase[] = transitions[state.phase];
      const phase: Phase | undefined = choices.find(candidate => bytes === this.encode(state, candidate));
      if (!phase) throw Error("DELIVERY_STORE_INVALID_OR_BINDING_CHANGED");
      state = { index: state.index + 1, phase, checksum: digest(bytes) };
    }
    return state;
  }

  // Only the successful link creator may act. EEXIST is a lost race, never ownership.
  append(previous: Checkpoint, phase: Phase): boolean {
    const choices: readonly Phase[] = transitions[previous.phase];
    if (!choices.includes(phase)) throw Error("DELIVERY_TRANSITION_INVALID");
    return publishExclusive(this.root, this.prefix + (previous.index + 1), this.encode(previous, phase));
  }
}

export function publishExclusive(root: string, name: string, bytes: string): boolean {
  const temp = join(root, ".staging-" + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try {
      linkSync(temp, join(root, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    const directory = openSync(root, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return true;
  } finally { unlinkSync(temp); }
}
