import assert from 'node:assert/strict';
import test from 'node:test';
import {
	classifyPullRequestEvent,
	createWorkflowRunGuard,
	evaluateRunContinuity,
} from '../../../scripts/sync-pr-project-status.mjs';

const REPO = 'morshoto/framekit';
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

test('classifyPullRequestEvent marks push, schedule, dispatch, and ambiguous events for full scan', () => {
	assert.deepEqual(
		classifyPullRequestEvent({ eventName: 'push', event: { ref: 'refs/heads/main' }, repository: REPO }),
		{ mode: 'full', reason: 'base-branch-push' },
	);
	assert.deepEqual(
		classifyPullRequestEvent({ eventName: 'schedule', event: {}, repository: REPO }),
		{ mode: 'full', reason: 'scheduled-repair' },
	);
	assert.deepEqual(
		classifyPullRequestEvent({ eventName: 'workflow_dispatch', event: {}, repository: REPO }),
		{ mode: 'full', reason: 'manual-dispatch' },
	);
	assert.deepEqual(
		classifyPullRequestEvent({ eventName: undefined, event: null, repository: REPO }),
		{ mode: 'full', reason: 'missing-event' },
	);
	assert.deepEqual(
		classifyPullRequestEvent({ eventName: 'unknown_event', event: {}, repository: REPO }),
		{ mode: 'full', reason: 'ambiguous-event' },
	);
});

test('classifyPullRequestEvent targets attributable PR lifecycle, edit, close, and review events', () => {
	const edited = classifyPullRequestEvent({
		eventName: 'pull_request_target',
		event: {
			action: 'edited',
			pull_request: { number: 101, body: 'Refs #51' },
			changes: { body: { from: 'Closes #50 and morshoto/framekit#52' } },
		},
		repository: REPO,
	});
	assert.deepEqual(edited, {
		mode: 'targeted',
		reason: 'pull_request_target:edited',
		pullRequestNumbers: [101],
		commitSha: null,
		hintIssueNumbers: [50, 52],
		includeClosedTargetLinks: true,
	});

	const closed = classifyPullRequestEvent({
		eventName: 'pull_request_target',
		event: {
			action: 'closed',
			pull_request: { number: 102, body: 'Refs #60' },
		},
		repository: REPO,
	});
	assert.deepEqual(closed, {
		mode: 'targeted',
		reason: 'pull_request_target:closed',
		pullRequestNumbers: [102],
		commitSha: null,
		hintIssueNumbers: [60],
		includeClosedTargetLinks: true,
	});

	const review = classifyPullRequestEvent({
		eventName: 'pull_request_review',
		event: { action: 'submitted', pull_request: { number: 103 } },
		repository: REPO,
	});
	assert.deepEqual(review, {
		mode: 'targeted',
		reason: 'pull_request_review:submitted',
		pullRequestNumbers: [103],
		commitSha: null,
		hintIssueNumbers: [],
		includeClosedTargetLinks: false,
	});

	const missingPr = classifyPullRequestEvent({
		eventName: 'pull_request_review_comment',
		event: { action: 'created', pull_request: {} },
		repository: REPO,
	});
	assert.deepEqual(missingPr, { mode: 'full', reason: 'missing-pr-number' });
});

test('classifyPullRequestEvent targets workflow_run and status events via PR numbers or commit SHA', () => {
	const byPr = classifyPullRequestEvent({
		eventName: 'workflow_run',
		event: {
			action: 'completed',
			workflow_run: { head_sha: SHA_A, pull_requests: [{ number: 104 }, { number: 104 }, { number: 105 }] },
		},
		repository: REPO,
	});
	assert.deepEqual(byPr, {
		mode: 'targeted',
		reason: 'workflow_run:pull_requests',
		pullRequestNumbers: [104, 105],
		commitSha: SHA_A,
		hintIssueNumbers: [],
		includeClosedTargetLinks: false,
	});

	const bySha = classifyPullRequestEvent({
		eventName: 'workflow_run',
		event: {
			action: 'completed',
			workflow_run: { head_sha: SHA_A, pull_requests: [] },
		},
		repository: REPO,
	});
	assert.deepEqual(bySha, {
		mode: 'targeted',
		reason: 'workflow_run:head_sha',
		pullRequestNumbers: [],
		commitSha: SHA_A,
		hintIssueNumbers: [],
		includeClosedTargetLinks: false,
	});

	const statusBySha = classifyPullRequestEvent({
		eventName: 'status',
		event: { sha: SHA_A },
		repository: REPO,
	});
	assert.deepEqual(statusBySha, {
		mode: 'targeted',
		reason: 'status:sha',
		pullRequestNumbers: [],
		commitSha: SHA_A,
		hintIssueNumbers: [],
		includeClosedTargetLinks: false,
	});

	assert.deepEqual(
		classifyPullRequestEvent({ eventName: 'status', event: { sha: 'not-a-sha' }, repository: REPO }),
		{ mode: 'full', reason: 'missing-status-sha' },
	);
});

test('evaluateRunContinuity allows targeted mode only when immediate predecessor completed successfully', () => {
	assert.deepEqual(
		evaluateRunContinuity({
			currentRunId: 202,
			currentRunNumber: 50,
			currentRunAttempt: 1,
			runs: [
				{ id: 202, run_number: 50, status: 'in_progress', conclusion: null },
				{ id: 201, run_number: 49, status: 'completed', conclusion: 'success' },
				{ id: 200, run_number: 48, status: 'completed', conclusion: 'cancelled' },
			],
		}),
		{ safeForTargeted: true, reason: 'predecessor-succeeded', predecessorRunNumber: 49 },
	);

	// Coalesced / cancelled predecessor triggers full reconciliation recovery.
	assert.deepEqual(
		evaluateRunContinuity({
			currentRunId: 203,
			currentRunNumber: 51,
			currentRunAttempt: 1,
			runs: [
				{ id: 203, run_number: 51, status: 'in_progress', conclusion: null },
				{ id: 202, run_number: 50, status: 'completed', conclusion: 'cancelled' },
				{ id: 201, run_number: 49, status: 'completed', conclusion: 'success' },
			],
		}),
		{ safeForTargeted: false, reason: 'predecessor-cancelled' },
	);

	// Failed or startup_failure predecessor triggers full reconciliation recovery.
	for (const conclusion of ['failure', 'timed_out', 'startup_failure', 'skipped']) {
		assert.deepEqual(
			evaluateRunContinuity({
				currentRunId: 203,
				currentRunNumber: 51,
				runs: [
					{ id: 203, run_number: 51, status: 'in_progress', conclusion: null },
					{ id: 202, run_number: 50, status: 'completed', conclusion },
				],
			}),
			{ safeForTargeted: false, reason: `predecessor-${conclusion}` },
		);
	}

	// Gap in run_number, active earlier run, rerun attempt, and initial run all fail closed to full.
	assert.deepEqual(
		evaluateRunContinuity({
			currentRunId: 203,
			currentRunNumber: 51,
			runs: [
				{ id: 203, run_number: 51, status: 'in_progress', conclusion: null },
				{ id: 201, run_number: 49, status: 'completed', conclusion: 'success' },
			],
		}),
		{ safeForTargeted: false, reason: 'predecessor-missing' },
	);
	assert.deepEqual(
		evaluateRunContinuity({
			currentRunId: 203,
			currentRunNumber: 51,
			runs: [
				{ id: 203, run_number: 51, status: 'in_progress', conclusion: null },
				{ id: 202, run_number: 50, status: 'completed', conclusion: 'success' },
				{ id: 201, run_number: 49, status: 'in_progress', conclusion: null },
			],
		}),
		{ safeForTargeted: false, reason: 'earlier-run-active' },
	);
	assert.deepEqual(
		evaluateRunContinuity({
			currentRunId: 203,
			currentRunNumber: 51,
			currentRunAttempt: 2,
			runs: [{ id: 202, run_number: 50, status: 'completed', conclusion: 'success' }],
		}),
		{ safeForTargeted: false, reason: 'rerun-attempt' },
	);
	assert.deepEqual(
		evaluateRunContinuity({
			currentRunId: 1,
			currentRunNumber: 1,
			runs: [{ id: 1, run_number: 1, status: 'in_progress', conclusion: null }],
		}),
		{ safeForTargeted: false, reason: 'initial-or-unknown-run' },
	);
});

test('createWorkflowRunGuard queries workflow history with shared request policy and fails closed on API error', async () => {
	const urls = [];
	const guard = createWorkflowRunGuard({
		repository: REPO,
		token: 'actions-token',
		runId: 302,
		runNumber: 80,
		runAttempt: 1,
		fetchImpl: async (url) => {
			urls.push(String(url));
			return Response.json({
				workflow_runs: [
					{ id: 302, run_number: 80, status: 'in_progress', conclusion: null },
					{ id: 301, run_number: 79, status: 'completed', conclusion: 'success' },
				],
			});
		},
	});
	assert.deepEqual(await guard.checkContinuity(), {
		safeForTargeted: true,
		reason: 'predecessor-succeeded',
		predecessorRunNumber: 79,
	});
	assert.match(urls[0], /\/repos\/morshoto\/framekit\/actions\/workflows\/project-pr-status\.yml\/runs\?per_page=20$/);

	// Permanent API error falls back cleanly to full reconciliation without throwing or leaking secrets.
	const logs = [];
	const failingGuard = createWorkflowRunGuard({
		repository: REPO,
		token: 'secret-token-value',
		runId: 302,
		runNumber: 80,
		log: (msg) => logs.push(msg),
		fetchImpl: async () => new Response('{"message":"secret-token-value"}', { status: 403 }),
	});
	assert.deepEqual(await failingGuard.checkContinuity(), {
		safeForTargeted: false,
		reason: 'run-history-unavailable',
	});
	assert.ok(!logs.join('\n').includes('secret-token-value'));
});
