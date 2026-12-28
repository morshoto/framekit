export interface EvidenceEnvironment {
  framekitVersion: string;
  finalCutVersion: string;
  gitCommit: string;
  nodeVersion: string;
  platform: string;
  architecture: string;
  osVersion: string;
}

export function evidenceEnvironment(root: string): Promise<EvidenceEnvironment>;

export function sanitizeCanonicalEvidence(run: unknown, environment: EvidenceEnvironment): unknown;

export function canonicalEvidenceDigest(snapshot: unknown): string;

export function hashCanonicalSourceMedia(snapshot: unknown): Promise<Array<{ mediaId: string; sha256: string }>>;

export function sanitizeDisposableNativeEvidence(run: unknown, environment: EvidenceEnvironment): {
  evidenceType: string;
  capabilities: { editor: Record<string, unknown>; analyzers: Record<string, unknown> };
  mutation: { operation: string; status: string };
  restoration: { restored: boolean };
  toolResults: unknown[];
};

export function sanitizePictureInPictureEvidence(run: unknown, environment: EvidenceEnvironment): any;
export function sanitizeNativeTitleEvidence(run: unknown, environment: EvidenceEnvironment): any;
export function sanitizeMaskEvidence(run: unknown, environment: EvidenceEnvironment): any;
export function sanitizeFillerRemovalEvidence(run: unknown, environment: EvidenceEnvironment): any;
export function sanitizeDialogueNormalizationEvidence(run: unknown, environment: EvidenceEnvironment): any;
export function approveRoughCutAction(request: unknown, ask: (prompt: string, challenge: string) => Promise<string>, inspect: () => Promise<unknown>, hashSource?: () => Promise<string>): Promise<string>;
export function approvedRoughCutImportTarget(target: unknown, restored: unknown, answer: unknown): {
  libraryId: string; eventId: string; projectId: string; sequenceId: string; revision: string;
};
export function assertRoughCutImportedSource(path: string, digest: string, imported: unknown): void;
export function assertRoughCutImportBinding(path: string, imported: unknown, results: unknown): void;
export function sanitizeRoughCutEvidence(run: unknown, environment: EvidenceEnvironment): any;
export function sanitizeCanonicalReadEvidence(run: unknown, environment: EvidenceEnvironment): unknown;
export function sanitizeIncrementalSyncEvidence(run: unknown, environment: EvidenceEnvironment): any;
