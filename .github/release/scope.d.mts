export function verificationScope(tag: string): "artifact-only" | "full" | undefined;
export function artifactNotesFor(tag: string): string | undefined;
export function releaseScope(tag: string, sha: string, version: string, expected?: string): "artifact-only" | "full";
export function assertArtifactRelease(release: unknown, requirePublic: boolean, tag: string): void;
export function sourceInstructions(sha: string): string;
