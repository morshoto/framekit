import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { speechReviewKey, type JsonSpeechReviewStore, type ReviewedSpeech, assertBriefSourceCoverage, assertCurrentAcceptedBrief, createEditDecisionPlan, sameAnalyzerDescriptor } from "@framekit/runtime";
import type { MusicLevelReader, AnalysisArtifactStore, AnalysisEvidenceContext, AnalysisRef, AnalysisSourceVerifier, CreativeBriefStore, EditDecisionPlan, EditDecisionPlanRequest, EditDecisionPlanResult, ProjectSnapshot, ProjectStore, SemanticMediaIndexStore, MediaUnderstanding, AnalyzerDescriptor } from "@framekit/runtime";

export type HeadlessDecisionRequest = Omit<EditDecisionPlanRequest, "reviewedSpeech" | "snapshot" | "brief" | "accepted" | "visualContext" | "speechContext" | "vadContext" | "audioContext">;

/** Read-only proposal; it neither approves nor executes any editor operation. */
export class HeadlessDecisionPlanService {
  constructor(private readonly options: {
    readProject(projectId: string): Promise<ProjectSnapshot>;
    storeForProject(projectId: string): CreativeBriefStore;
    artifacts: AnalysisArtifactStore;
    reviews?: JsonSpeechReviewStore;
    index: SemanticMediaIndexStore;
    currentProvider(kind: AnalysisEvidenceContext["kind"]): AnalyzerDescriptor | undefined | Promise<AnalyzerDescriptor | undefined>;
    verifySource: AnalysisSourceVerifier;
    readMusicLevels?: MusicLevelReader;
  }) {}

  async plan(input: HeadlessDecisionRequest): Promise<EditDecisionPlanResult> {
    return this.buildPlan(input);
  }

  /** Validate replacements with the same mapping, protections and evidence
   * guards as an ordinary plan before the review becomes visible. */
  async reviewSpeech(input: HeadlessDecisionRequest, digest: string, words: ReviewedSpeech["words"]) {
    const reviews = this.options.reviews;
    input = structuredClone(input);
    words = structuredClone(words);
    if (!reviews || !input.takeReview || input.takeReview.selection || input.takeReview.pacing) {
      throw new Error("SPEECH_REVIEW_INVALID: obtain a take comparison without a selection first");
    }
    return this.withAcceptedPlan(input,digest,async plan => {
      const evidence = plan.decisions.find(d=>d.kind==="speech-evidence");
      const key = await this.assertCurrentEvidence(input);
      if (!key || !evidence || (!words && !evidence.correction?.words)) {
        throw new Error("SPEECH_REVIEW_INVALID: missing take evidence or nothing to restore");
      }
      return reviews.save(key,{
        originalArtifactDigest:evidence.analysisRef.artifactDigest,reviewedPlanDigest:digest,words,
        ...(evidence.correction ? {previousReviewDigest:evidence.correction.digest} : {}),
      },async candidate => {
        const checked = await this.buildPlan(input,candidate);
        if (checked.status !== "available") throw new Error("SPEECH_REVIEW_INVALID: "+checked.reason);
      });
    });
  }

  private async buildPlan(input: HeadlessDecisionRequest, candidate?: ReviewedSpeech): Promise<EditDecisionPlanResult> {
    try {
      input = structuredClone(input);
      const before = await this.options.readProject(input.projectId);
      const store = this.options.storeForProject(input.projectId);
      const brief = await store.read(input.projectId);
      if (brief.state !== "accepted") return { status: "unavailable", reason: "BRIEF_NOT_ACCEPTED: review and accept the current brief first" };
      const context = (ref: AnalysisRef | undefined): AnalysisEvidenceContext | undefined => ref && ({
        kind: ref.kind, source: ref.source, provider: ref.provider, revision: input.revision, range: ref.range,
      });
      const key = await this.assertCurrentEvidence(input);
      const current = key && this.options.reviews ? await this.options.reviews.read(key) : undefined;
      const reviewedSpeech = candidate ?? current;
      const result = await createEditDecisionPlan({ ...input, reviewedSpeech, snapshot: before, brief: brief.brief, accepted: brief.accepted,
        visualContext: context(input.visualRef), speechContext: context(input.speechRef), vadContext: context(input.vadRef), audioContext: context(input.audioRef),
      }, this.options.artifacts, this.options.verifySource, store, this.options.readMusicLevels);
      if (result.status !== "available" && result.code !== "EMPTY_TIMELINE") return result;
      const drift = await this.verifyPlanStability(input, before, store, brief.accepted);
      if (drift) return drift;
      if (key && this.options.reviews && (await this.options.reviews.read(key))?.digest !== current?.digest) {
        return {status:"unavailable",reason:"STALE_DECISION_PLAN: speech review changed during planning"};
      }
      if (result.status !== "available") {
        return {
          status: "unavailable",
          code: "EMPTY_TIMELINE",
          reason: "EMPTY_TIMELINE: headless.decision.plan requires an existing placed occurrence on the timeline, but this timeline is empty. Do not fall back to headless.rough-cut unless you explicitly want a semantic rough cut.",
          nextStep: before.media.length > 0
            ? "Place registered source media on the timeline first using headless.edit.approved-preview and headless.edit.approved-execute (insert-occurrence), inspect the updated revision and occurrenceId, re-accept the brief and re-pin analysis for the new revision, then call headless.decision.plan."
            : "Register source media with headless.media.register and place an initial occurrence on the timeline using headless.edit.approved-preview and headless.edit.approved-execute (insert-occurrence), inspect the updated revision and occurrenceId, re-accept the brief and pin analysis for the new revision, then call headless.decision.plan.",
        };
      }
      return result;
    } catch (error) {
      return { status: "unavailable", reason: error instanceof Error ? error.message : "Headless decision planning failed" };
    }
  }

  private async verifyPlanStability(
    input: HeadlessDecisionRequest,
    before: ProjectSnapshot,
    store: CreativeBriefStore,
    accepted: Parameters<typeof assertCurrentAcceptedBrief>[2],
  ): Promise<EditDecisionPlanResult | undefined> {
    const after = await this.options.readProject(input.projectId);
    if (!isDeepStrictEqual(before, after)) return { status: "unavailable", reason: "STALE_CONTEXT: project changed during planning" };
    await this.assertCurrentEvidence(input);
    await assertCurrentAcceptedBrief(store, input.projectId, accepted);
    await this.assertCurrentProviders(input);
    const finalProject = await this.options.readProject(input.projectId);
    if (!isDeepStrictEqual(before, finalProject)) return { status: "unavailable", reason: "STALE_CONTEXT: project changed during provider verification" };
    await assertCurrentAcceptedBrief(store, input.projectId, accepted);
    await this.assertCurrentProviders(input);
    return undefined;
  }

  /** Hold the cooperating brief-writer lock through the bound operation. */
  async withAcceptedPlan<T>(input: HeadlessDecisionRequest, digest: string, operation: (plan: EditDecisionPlan, lockedProject: ProjectStore) => Promise<T>): Promise<T> {
    input = structuredClone(input);
    const store = this.options.storeForProject(input.projectId);
    const brief = await store.read(input.projectId);
    if (brief.state !== "accepted") throw new Error("BRIEF_NOT_ACCEPTED: the current brief requires review");
    return store.withAcceptedBrief(input.projectId, brief.accepted, async (lockedProject) => {
      const current = await this.plan(input);
      if (current.status !== "available" || current.plan.planDigest !== digest) throw new Error("STALE_DECISION_PLAN: inputs changed after review");
      return operation(current.plan, lockedProject);
    });
  }

  /** Preserve the edit and Undo record if a post-commit check or lock release fails. */
  async executeAcceptedPlan<T>(input: HeadlessDecisionRequest, digest: string, execute: (lockedProject: ProjectStore) => Promise<T>, verify: (edit: T, plan: EditDecisionPlan) => Promise<void>) {
    input = structuredClone(input);
    let committed: T | undefined;
    let completed = false;
    try {
      return await this.withAcceptedPlan(input, digest, async (plan, lockedProject) => {
        committed = await execute(lockedProject);
        completed = true;
        committed = structuredClone(committed);
        await verify(structuredClone(committed), structuredClone(plan));
        await this.recheckEvidence(input, plan);
        await verify(structuredClone(committed), structuredClone(plan));
        await this.assertCurrentProviders(input);
        await verify(structuredClone(committed), structuredClone(plan));
        await this.assertCurrentProviders(input);
        return { status: "applied" as const, edit: committed, planDigest: digest,
          notice: "Headless edit only; evidence checks are point-in-time and do not establish native execution or dialogue audibility." };
      });
    } catch (error) {
      if (!completed) throw error;
      return { status: "applied-unverified" as const, edit: committed as T, planDigest: digest,
        notice: "The edit committed, but a post-edit readback, evidence or lock check failed; inspect the project and Undo before continuing." };
    }
  }

  /** Recheck point-in-time source and analysis observations after a committed edit. */
  async recheckEvidence(input: HeadlessDecisionRequest, plan: EditDecisionPlan): Promise<void> {
    input = structuredClone(input);
    plan = structuredClone(plan);
    const store = this.options.storeForProject(input.projectId);
    const brief = await store.read(input.projectId);
    if (brief.state !== "accepted") throw new Error("BRIEF_NOT_ACCEPTED: the current brief requires review");
    await assertCurrentAcceptedBrief(store, input.projectId, plan.acceptedBrief);
    const snapshot = await this.options.readProject(input.projectId);
    assertBriefSourceCoverage(plan.acceptedBrief, brief.brief, snapshot.media);
    await this.assertCurrentEvidence(input);
    const sources = [plan.source, ...brief.brief.sourceCoverage.map((item) => snapshot.media.find((source) => source.mediaId === item.sourceId)!),
      ...[input.speechRef, input.vadRef, input.audioRef, input.visualRef].flatMap((ref) => ref ? [ref.source] : []), ...(input.music.music ? [input.music.music] : [])];
    for (const source of sources) await this.options.verifySource(source);
    await this.assertCurrentEvidence(input);
    await assertCurrentAcceptedBrief(store, input.projectId, plan.acceptedBrief);
    await this.assertCurrentProviders(input);
  }

  private async assertCurrentProviders(input: HeadlessDecisionRequest): Promise<void> {
    for (const ref of [input.speechRef, input.vadRef, input.audioRef, input.visualRef]) {
      if (!ref) continue;
      const configured = await this.options.currentProvider(ref.kind);
      if (!configured || !sameAnalyzerDescriptor(configured, ref.provider)) {
        throw new Error("ANALYSIS_STALE_PROVIDER: configured analyzer differs from the pinned reference");
      }
    }
  }

  private async assertCurrentEvidence(input: HeadlessDecisionRequest) {
    let key: string | undefined;
    for (const ref of [input.speechRef, input.vadRef, input.audioRef, input.visualRef]) {
      if (!ref) continue;
      const configured = await this.options.currentProvider(ref.kind);
      if (!configured || !sameAnalyzerDescriptor(configured, ref.provider)) {
        throw new Error("ANALYSIS_STALE_PROVIDER: configured analyzer differs from the pinned reference");
      }
      const current = await this.options.index.load(ref.source);
      const bytes = await this.options.artifacts.get(ref.artifactDigest);
      if (!current || !bytes) throw new Error("ANALYSIS_STALE: current analysis or pinned artifact is unavailable");
      if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== ref.artifactDigest) {
        throw new Error("ANALYSIS_STALE: pinned artifact digest mismatch");
      }
      const pinned = JSON.parse(Buffer.from(bytes).toString("utf8")) as MediaUnderstanding;
      const capability = ref.kind === "visual" ? "visual" : ref.kind === "audio" ? "audio" : "speech";
      if (capability === "speech" && this.options.reviews && !key) key = speechReviewKey(input,pinned);
      const relevant = (record: MediaUnderstanding) => ({ mediaId: record.mediaId, source: record.source, sourceIdentity: record.sourceIdentity, analysisRevision: record.analysisRevision,
        analysis: record.analysis.filter((item) => item.capability === capability),
        payload: capability === "visual" ? record.visual : capability === "audio" ? record.audio : record.speech });
      const latest = await this.options.index.load(ref.source);
      if (!latest || !isDeepStrictEqual(relevant(current), relevant(pinned)) || !isDeepStrictEqual(relevant(latest), relevant(pinned))) {
        throw new Error("ANALYSIS_STALE: relevant source analysis changed after pinning");
      }
    }
    await this.assertCurrentProviders(input);
    return key;
  }
}
