export declare function runPublishStages(
  call: (name: string, args: Record<string, unknown>) => Promise<any>,
  input: { artifactPath: string; targetLibraryPath: string; artifactDigest: string } & ({ transactionId: string; headlessExecutionId?: never } | { headlessExecutionId: string; transactionId?: never }),
  onStage: (stage: string, job: any) => unknown,
  beforeDispatch?: (jobId: string) => Promise<void>,
  options?: { stopAfterDispatch?: boolean },
): Promise<any>;
export declare function verifyPublishedTarget(input: {
  result: any;
  beforeLive: any;
  afterLive: any;
  expectedProject: string;
  expectedSequence?: string;
  sourceSequence?: string;
  targetLibraryPath?: string;
}): void;
export declare function verifyAcceptanceFixture(snapshot: any): void;
export declare function verifyPublisherPreflight(editor: any, expectedCommit: string): void;
export declare function buildPublisherEvidence(input: any): any;
export declare function verifyBaselineTarget(live: any, expected: { projectId: string; sequenceId: string; revisionId: string }): void;
export declare function readPublisherBaseline(
  call: (name: string) => Promise<unknown>,
  expected: { empty: true } | { projectId: string; sequenceId: string; revisionId: string },
): Promise<unknown>;
