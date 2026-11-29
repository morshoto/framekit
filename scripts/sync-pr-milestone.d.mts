export interface IssueMilestone {
	id: number;
	number: number;
	title: string;
}

export type MilestoneDecision =
	| { action: 'update'; milestone: IssueMilestone }
	| { action: 'unchanged'; milestone: IssueMilestone }
	| { action: 'skip'; reason: 'no-linked-issues' | 'no-linked-milestone' | 'conflicting-milestones' | 'pull-request-not-open' };

export function extractIssueReferences(body: string): number[];
export function resolvePullRequestMilestone(
	linkedIssues: Array<{ number: number; milestone: IssueMilestone | null }>,
	currentMilestone: IssueMilestone | null,
): MilestoneDecision;
export function syncPullRequestMilestone(options: {
	repository: string;
	pullRequestNumber: number;
	body: string;
	token: string;
	apiUrl: string;
	fetchImpl?: typeof fetch;
	requireOpen?: boolean;
	timelineRetryDelaysMs?: number[];
	sleepImpl?: (milliseconds: number) => Promise<void>;
}): Promise<{ action: 'updated'; milestoneNumber: number } | MilestoneDecision>;

export function repairPullRequestMilestone(options: {
	repository: string;
	pullRequestNumber: number;
	token: string;
	apiUrl?: string;
	fetchImpl?: typeof fetch;
}): Promise<{ action: 'updated'; milestoneNumber: number } | MilestoneDecision | { action: 'skip'; reason: 'pull-request-not-found' | 'pull-request-not-open' | 'pull-request-not-same-repository' }>;
