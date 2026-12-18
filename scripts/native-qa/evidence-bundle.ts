import { inspectRun } from "./run-store.js";
import { readQaEvidence } from "./supervisor.js";
import { readQaArtifactEvidence } from "./artifact-evidence.js";
import { readQaPublisherFixtureEvidence } from "./publisher-fixture-evidence.js";
import { readQaPublisherSourceEvidence } from "./publisher-source-evidence.js";
import { readQaPublisherStages } from "./publisher-stages.js";
import { readQaPluginEvidence } from "./plugin-evidence.js";
import { readQaPublisherObservations } from "./publisher-observation.js";
import { readQaPublisherVerificationClaim } from "./publisher-supervision.js";
import { readQaPublisherSimulation } from "./publisher-simulation.js";
import { readQaEvidenceReuseAssessment, type QaEvidenceReuseRecord } from "./evidence-reuse.js";

type QaEvidenceReuseBundleError = "QA_REUSE_EVIDENCE_CORRUPT" | "QA_RUN_UNSAFE_PATH";

async function readIsolatedEvidenceReuse(root: string, qaRunId: string): Promise<{
  evidenceReuse: QaEvidenceReuseRecord | null;
  evidenceReuseError: QaEvidenceReuseBundleError | null;
}> {
  try {
    return { evidenceReuse: await readQaEvidenceReuseAssessment(root, qaRunId), evidenceReuseError: null };
  } catch (error) {
    const code: QaEvidenceReuseBundleError = error instanceof Error && error.message === "QA_RUN_UNSAFE_PATH"
      ? "QA_RUN_UNSAFE_PATH"
      : "QA_REUSE_EVIDENCE_CORRUPT";
    return { evidenceReuse: null, evidenceReuseError: code };
  }
}

/** Return a bounded observation of persisted evidence, never a native outcome or authorization. */
export async function readQaEvidenceBundle(root: string, qaRunId: string) {
  const collect = async () => {
    const run = await inspectRun(root, qaRunId);
    const [headless, artifact, publisherFixture, publisherSources, publisherStages, plugin, publisherObservations, publisherVerification, publisherSimulation, reuseObservation] = await Promise.all([
      readQaEvidence(root, qaRunId), readQaArtifactEvidence(root, qaRunId),
      readQaPublisherFixtureEvidence(root, qaRunId), readQaPublisherSourceEvidence(root, qaRunId),
      readQaPublisherStages(root, qaRunId), readQaPluginEvidence(root, qaRunId), readQaPublisherObservations(root, qaRunId), readQaPublisherVerificationClaim(root, qaRunId),
      run.headlessProfile === "publisher-simulation-v1" ? readQaPublisherSimulation(root, qaRunId) : null,
      readIsolatedEvidenceReuse(root, qaRunId),
    ]);
    if (headless.dispatch !== run.dispatch || publisherStages.dispatch !== run.dispatch) throw new Error("QA_EVIDENCE_CHANGED");
    return {
      run, headless, artifact, publisherFixture, publisherSources, publisherStages, plugin, publisherObservations, publisherVerification, publisherSimulation,
      evidenceReuse: reuseObservation.evidenceReuse,
      evidenceReuseError: reuseObservation.evidenceReuseError,
    };
  };
  const first = await collect();
  const second = await collect();
  if (JSON.stringify(first) !== JSON.stringify(second)) throw new Error("QA_EVIDENCE_CHANGED");
  return { ...second, dispatch: second.run.dispatch, verdict: "BLOCKED" as const,
    scope: "persisted-observation" as const, nativeQuiescence: "unproven" as const, dispatchAllowed: false as const };
}
