import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AnalysisArtifactStore } from "../planning/analysis-evidence.js";
import type { ReviewedSpeech } from "../planning/speech-evidence.js";
import type { EditDecisionPlanRequest } from "../planning/edit-decision-plan.js";
import type { MediaUnderstanding } from "../domain/media.js";

const hash = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

/** Bind to the relevant speech payload only. Adding unrelated audio analysis
 * must not restore a previous take by changing the enclosing artifact hash. */
export function speechReviewKey(
  target: Pick<EditDecisionPlanRequest, "projectId" | "timelineId" | "occurrenceId" | "revision">,
  record: MediaUnderstanding,
) {
  const { projectId, timelineId, occurrenceId, revision } = target;
  const encoded = JSON.stringify([projectId,timelineId,occurrenceId,revision,record.sourceIdentity,record.analysisRevision,record.speech],
    (_, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]])) : value);
  return hash(Buffer.from(encoded));
}

/** Each correction is a new immutable artifact. Only the active digest moves.
 * Writers must hold the same accepted-brief and project locks as execution. */
export class JsonSpeechReviewStore {
  constructor(private readonly directory: string, private readonly artifacts: AnalysisArtifactStore) {}

  private path(key: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(key)) throw new Error("SPEECH_REVIEW_INVALID: invalid review binding");
    return join(this.directory,key.slice(7));
  }

  async read(key: string): Promise<ReviewedSpeech | undefined> {
    let digest: string;
    try { digest = await readFile(this.path(key),"utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const bytes = await this.artifacts.get(digest);
    if (!bytes || hash(bytes) !== digest) throw new Error("SPEECH_REVIEW_INVALID: review missing or damaged");
    const record = JSON.parse(Buffer.from(bytes).toString("utf8"));
    if (record.key !== key || record.schemaVersion !== 1) throw new Error("SPEECH_REVIEW_INVALID: review target changed");
    return {...record.review,digest};
  }

  async save(key: string, review: Omit<ReviewedSpeech,"digest">, validate: (candidate: ReviewedSpeech) => Promise<void>) {
    const bytes = Buffer.from(JSON.stringify({schemaVersion:1,key,review}));
    const digest = hash(bytes);
    const candidate = {...structuredClone(review),digest};
    await validate(candidate);
    if ((await this.read(key))?.digest !== candidate.previousReviewDigest) {
      throw new Error("STALE_DECISION_PLAN: speech review changed");
    }
    await this.artifacts.put(digest,bytes);
    await mkdir(this.directory,{recursive:true});
    const temporary = join(this.directory,randomUUID()+".tmp");
    try {
      await writeFile(temporary,digest,{flag:"wx",mode:0o600});
      await rename(temporary,this.path(key));
    } finally { await rm(temporary,{force:true}); }
    return candidate;
  }
}
