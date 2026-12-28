import { mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MediaSourceIdentity, MediaUnderstanding } from "../domain/media.js";
import { sameMediaSourceIdentity } from "../domain/media.js";

export const SEMANTIC_MEDIA_INDEX_SCHEMA_VERSION = 1 as const;

export interface SemanticMediaIndexDocument {
  schemaVersion: typeof SEMANTIC_MEDIA_INDEX_SCHEMA_VERSION;
  entries: MediaUnderstanding[];
}

/** Persistent, provider-neutral source-media analysis storage. */
export interface SemanticMediaIndexStore {
  load(source: MediaSourceIdentity): Promise<MediaUnderstanding | undefined>;
  list(): Promise<MediaUnderstanding[]>;
  save(understanding: MediaUnderstanding): Promise<void>;
  /** Compare the media slot again at publication, including replacements at the same ID. */
  beginRefresh?(mediaId: string): Promise<(entry: MediaUnderstanding) => Promise<void>>;
}

/** Deterministic store for runtime and integration tests. */
export class InMemorySemanticMediaIndexStore implements SemanticMediaIndexStore {
  private readonly entries: MediaUnderstanding[] = [];

  public async load(source: MediaSourceIdentity): Promise<MediaUnderstanding | undefined> {
    const entry = this.entries.find((candidate) => sameMediaSourceIdentity(candidate.sourceIdentity, source));
    return entry ? structuredClone(entry) : undefined;
  }

  public async list(): Promise<MediaUnderstanding[]> {
    return structuredClone(this.entries);
  }

  public async beginRefresh(mediaId: string) {
    const before = this.entries.find(entry => entry.mediaId === mediaId);
    return async (entry: MediaUnderstanding) => {
      if (entry.mediaId !== mediaId || before !== this.entries.find(item => item.mediaId === mediaId)) {
        throw new Error("STALE_CONTEXT: semantic evidence changed during analysis");
      }
      await this.save(entry);
    };
  }

  public async save(understanding: MediaUnderstanding): Promise<void> {
    const retained = this.entries.filter((candidate) => candidate.mediaId !== understanding.mediaId);
    retained.push(structuredClone(understanding));
    retained.sort((left, right) => left.mediaId.localeCompare(right.mediaId));
    this.entries.splice(0, this.entries.length, ...retained);
  }
}

/** Atomic JSON persistence for a local semantic media index. */
export class JsonSemanticMediaIndexStore implements SemanticMediaIndexStore {
  public constructor(private readonly path: string) {}

  public async load(source: MediaSourceIdentity): Promise<MediaUnderstanding | undefined> {
    const document = await this.readDocument();
    const entry = document.entries.find((candidate) => sameMediaSourceIdentity(candidate.sourceIdentity, source));
    return entry ? structuredClone(entry) : undefined;
  }

  public async list(): Promise<MediaUnderstanding[]> {
    return structuredClone((await this.readDocument()).entries);
  }

  public async beginRefresh(mediaId: string) {
    const before = (await this.readDocument()).entries.find(entry => entry.mediaId === mediaId);
    return (entry: MediaUnderstanding) => this.publish(entry, { mediaId, before });
  }

  public async save(understanding: MediaUnderstanding): Promise<void> {
    await this.publish(understanding);
  }

  private async publish(entry: MediaUnderstanding, expected?: { mediaId: string; before?: MediaUnderstanding }) {
    await mkdir(dirname(this.path), { recursive: true });
    const lock = `${this.path}.lock`;
    const release = await acquirePublicationLock(lock);
    try {
      const document = await this.readDocument();
      const current = document.entries.find(item => item.mediaId === entry.mediaId);
      if (expected && (expected.mediaId !== entry.mediaId || JSON.stringify(current) !== JSON.stringify(expected.before))) {
        throw new Error("STALE_CONTEXT: semantic evidence changed during analysis");
      }
      await this.writeDocument(document, entry);
    } finally {
      await release();
    }
  }

  private async writeDocument(document: SemanticMediaIndexDocument, understanding: MediaUnderstanding) {
    document.entries = [
      ...document.entries.filter((candidate) => candidate.mediaId !== understanding.mediaId),
      structuredClone(understanding),
    ].sort((left, right) => left.mediaId.localeCompare(right.mediaId));
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(document)}\n`, { encoding: "utf8", flag: "wx" });
      await rename(temporary, this.path);
    } finally {
      try {
        await unlink(temporary);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
    }
  }

  private async readDocument(): Promise<SemanticMediaIndexDocument> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return { schemaVersion: SEMANTIC_MEDIA_INDEX_SCHEMA_VERSION, entries: [] };
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error("SEMANTIC_INDEX_CORRUPT: index JSON is malformed");
    }
    if (!value || typeof value !== "object"
      || (value as { schemaVersion?: unknown }).schemaVersion !== SEMANTIC_MEDIA_INDEX_SCHEMA_VERSION
      || !Array.isArray((value as { entries?: unknown }).entries)) {
      throw new Error("SEMANTIC_INDEX_CORRUPT: unsupported semantic index document");
    }
    const document = value as SemanticMediaIndexDocument;
    const ids = new Set<string>();
    for (const entry of document.entries) {
      if (typeof entry?.mediaId !== "string" || !entry.mediaId.trim() || ids.has(entry.mediaId)
        || entry.sourceIdentity?.mediaId !== entry.mediaId || entry.sourceIdentity.source !== entry.source
        || !Array.isArray(entry.analysis) || !entry.analysisRevision?.id) {
        throw new Error("SEMANTIC_INDEX_CORRUPT: invalid or duplicate media slot");
      }
      ids.add(entry.mediaId);
    }
    return document;
  }
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT");
}

// Publish an already populated directory. A contender can only rename over an
// empty directory, never over a live owner's unique marker.
async function acquirePublicationLock(lock: string) {
  const marker = `${process.pid}-${randomUUID()}`;
  const staging = `${lock}.${marker}`;
  await mkdir(staging);
  const deadline = Date.now() + 2000;
  try {
    await writeFile(join(staging, marker), "", { flag: "wx" });
    for (;;) {
      try {
        await rename(staging, lock);
        return () => releaseMarker(lock, marker);
      } catch (error) {
        if (!hasCode(error, "EEXIST", "ENOTEMPTY")) throw error;
        if (Date.now() >= deadline) throw new Error("SEMANTIC_INDEX_BUSY: concurrent publication");
        await recoverDeadOwner(lock);
        await delay(5);
      }
    }
  } catch (error) {
    await releaseMarker(staging, marker);
    throw error;
  }
}

async function recoverDeadOwner(lock: string) {
  let names: string[];
  try { names = await readdir(lock); }
  catch (error) { if (isMissingFile(error)) return; throw error; }
  const marker = names[0];
  if (names.length !== 1 || !marker || !/^[1-9]\d{0,9}-[0-9a-f-]{36}$/.test(marker)) return;
  try { process.kill(Number(marker.split("-")[0]), 0); }
  catch (error) {
    // PID reuse, permission failures and unknown markers fail closed.
    if (hasCode(error, "ESRCH")) await releaseMarker(lock, marker);
  }
}

async function releaseMarker(lock: string, marker: string) {
  try { await unlink(join(lock, marker)); }
  catch (error) { if (!isMissingFile(error)) throw error; }
  // Another writer may already have atomically installed a populated directory.
  try { await rmdir(lock); }
  catch (error) { if (!hasCode(error, "ENOENT", "ENOTEMPTY", "EEXIST")) throw error; }
}

function hasCode(error: unknown, ...codes: string[]) {
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
}
