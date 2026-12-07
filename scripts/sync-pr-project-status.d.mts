import type { ProjectStatus, ProjectStatusClient } from './sync-project-status.mjs';

export interface PullRequestStatusSnapshot {
	number: number;
	issueNumbers: number[];
	mergeable: string;
	mergeStateStatus: string;
	isDraft: boolean;
	checks: Array<{ required: boolean; status?: string; conclusion?: string | null; state?: string }>;
}
export interface PullRequestIndexEntry {
	number: number;
	headRefOid: string | null;
	issueNumbers: number[];
}

export interface PullRequestLinkSummary {
	number: number;
	state: string;
	issueNumbers: number[];
}

export interface PullRequestStatusSource {
	readOpenPullRequests(): Promise<PullRequestStatusSnapshot[]>;
	readOpenPullRequestIndex?(): Promise<PullRequestIndexEntry[]>;
	readPullRequestLinks?(number: number): Promise<PullRequestLinkSummary | null>;
	readPullRequestsByNumbers?(numbers: number[]): Promise<PullRequestStatusSnapshot[]>;
}
export type PullRequestEventPlan =
	| { mode: 'full'; reason: string }
	| {
		mode: 'targeted';
		reason: string;
		pullRequestNumbers: number[];
		commitSha: string | null;
		hintIssueNumbers: number[];
		includeClosedTargetLinks: boolean;
	};

export type RunContinuityResult =
	| { safeForTargeted: true; reason: 'predecessor-succeeded'; predecessorRunNumber: number }
	| { safeForTargeted: false; reason: string };

export interface WorkflowRunGuard {
	checkContinuity(): Promise<RunContinuityResult>;
}

export function choosePullRequestStatus(pr: Omit<PullRequestStatusSnapshot, 'number' | 'issueNumbers'>): ProjectStatus;
export function extractLinkedIssueNumbers(body: string, repository: string): number[];
export function classifyPullRequestEvent(options: {
	eventName?: string;
	event?: Record<string, unknown> | null;
	repository: string;
}): PullRequestEventPlan;
export function evaluateRunContinuity(options: {
	runs?: Array<{ id?: number; run_number?: number; status?: string; conclusion?: string | null }> | null;
	currentRunId?: number;
	currentRunNumber?: number;
	currentRunAttempt?: number;
}): RunContinuityResult;
export function createWorkflowRunGuard(options: {
	repository?: string;
	token?: string;
	runId?: number;
	runNumber?: number;
	runAttempt?: number;
	workflowFile?: string;
	apiUrl?: string;
	fetchImpl?: typeof fetch;
	log?: (message: string) => void;
}): WorkflowRunGuard;
export function createPullRequestStatusSource(options: {
	repository: string;
	token: string;
	apiUrl?: string;
	fetchImpl?: typeof fetch;
}): PullRequestStatusSource;
export interface PullRequestReconciliationSummary {
	mode: 'targeted' | 'full';
	reason: string;
	targetPullRequests: number[];
	targetIssues: number[];
	fetchedPullRequests: number[];
	results: Array<{ number: number; status: ProjectStatus; action: 'updated' | 'unchanged' }>;
}

export function reconcilePullRequestStatuses(options: {
	client: ProjectStatusClient;
	source: PullRequestStatusSource;
	eventName?: string;
	event?: Record<string, unknown> | null;
	repository?: string;
	runGuard?: WorkflowRunGuard;
}): Promise<PullRequestReconciliationSummary>;
export function syncPullRequestStatuses(options: {
	client: ProjectStatusClient;
	source: PullRequestStatusSource;
	eventName?: string;
	event?: Record<string, unknown> | null;
	repository?: string;
	runGuard?: WorkflowRunGuard;
}): Promise<Array<{ number: number; status: ProjectStatus; action: 'updated' | 'unchanged' }>>;
