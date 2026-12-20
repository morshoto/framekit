import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';
import {
	createProjectStatusClient,
	PROJECT_STATUSES,
} from '../../../scripts/sync-project-status.mjs';
import {
	classifyPullRequestEvent,
	createPullRequestStatusSource,
	createWorkflowRunGuard,
	evaluateRunContinuity,
	reconcilePullRequestStatuses,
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

test('readOpenPullRequestIndex paginates open PRs and closing links without heavy check or mergeability fields', async () => {
	const done = { hasNextPage: false, endCursor: null };
	const queries = [];
	const source = createPullRequestStatusSource({
		repository: REPO,
		token: 'fixture',
		fetchImpl: async (_url, init) => {
			const { query, variables } = JSON.parse(init.body);
			queries.push({ query, variables });
			if (query.includes('pullRequests(first:100,states:OPEN')) {
				for (const forbidden of ['mergeable', 'mergeStateStatus', 'statusCheckRollup', 'potentialMergeCommit', 'isRequired']) {
					assert.equal(query.includes(forbidden), false, `index query must not request ${forbidden}`);
				}
				if (!variables.after) {
					return Response.json({
						data: {
							repository: {
								pullRequests: {
									nodes: [
										{
											number: 101,
											body: 'Refs #10',
											headRefOid: SHA_A,
											closingIssuesReferences: {
												nodes: [
													{ number: 11, repository: { nameWithOwner: REPO } },
													{ number: 99, repository: { nameWithOwner: 'other/repo' } },
												],
												pageInfo: { hasNextPage: true, endCursor: 'links-p2' },
											},
										},
									],
									pageInfo: { hasNextPage: true, endCursor: 'prs-p2' },
								},
							},
						},
					});
				}
				return Response.json({
					data: {
						repository: {
							pullRequests: {
								nodes: [
									{
										number: 102,
										body: 'Chore without issue ref',
										headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
										closingIssuesReferences: { nodes: [], pageInfo: done },
									},
								],
								pageInfo: done,
							},
						},
					},
				});
			}
			if (query.includes('closingIssuesReferences(first:100,after:$after)')) {
				assert.equal(variables.number, 101);
				assert.equal(variables.after, 'links-p2');
				return Response.json({
					data: {
						repository: {
							pullRequest: {
								closingIssuesReferences: {
									nodes: [{ number: 12, repository: { nameWithOwner: REPO } }],
									pageInfo: done,
								},
							},
						},
					},
				});
			}
			throw new Error(`Unexpected GraphQL query: ${query}`);
		},
	});

	const index = await source.readOpenPullRequestIndex();
	assert.deepEqual(index, [
		{ number: 101, headRefOid: SHA_A, issueNumbers: [10, 11, 12] },
		{ number: 102, headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', issueNumbers: [] },
	]);
	assert.equal(queries.length, 3);
});

test('readPullRequestLinks captures sidebar closing links on closed PRs and paginates them', async () => {
	const done = { hasNextPage: false, endCursor: null };
	const source = createPullRequestStatusSource({
		repository: REPO,
		token: 'fixture',
		fetchImpl: async (_url, init) => {
			const { query, variables } = JSON.parse(init.body);
			if (query.includes('closingIssuesReferences(first:100,after:$after)')) {
				return Response.json({
					data: {
						repository: {
							pullRequest: {
								closingIssuesReferences: {
									nodes: [{ number: 52, repository: { nameWithOwner: REPO } }],
									pageInfo: done,
								},
							},
						},
					},
				});
			}
			if (variables.number === 404) {
				return Response.json({ data: { repository: { pullRequest: null } } });
			}
			return Response.json({
				data: {
					repository: {
						pullRequest: {
							number: 101,
							state: 'CLOSED',
							body: 'Fixes wording only',
							closingIssuesReferences: {
								nodes: [{ number: 51, repository: { nameWithOwner: REPO } }],
								pageInfo: { hasNextPage: true, endCursor: 'c2' },
							},
						},
					},
				},
			});
		},
	});

	assert.deepEqual(await source.readPullRequestLinks(101), {
		number: 101,
		state: 'CLOSED',
		issueNumbers: [51, 52],
	});
	assert.equal(await source.readPullRequestLinks(404), null);
});

test('readPullRequestsByNumbers fetches only targeted PRs, batches competing PRs, and skips closed PRs', async () => {
	const done = { hasNextPage: false, endCursor: null };
	let calls = 0;
	const source = createPullRequestStatusSource({
		repository: REPO,
		token: 'fixture',
		fetchImpl: async (_url, init) => {
			calls += 1;
			const { query, variables } = JSON.parse(init.body);
			if (Number.isInteger(variables.number)) {
				return Response.json({
					data: {
						repository: {
							pullRequest: {
								number: variables.number,
								body: 'Refs #50',
								state: 'OPEN',
								isDraft: false,
								mergeable: 'MERGEABLE',
								mergeStateStatus: 'CLEAN',
								closingIssuesReferences: { nodes: [], pageInfo: done },
								commits: { nodes: [] },
								potentialMergeCommit: null,
							},
						},
					},
				});
			}
			const repository = {};
			for (const [, alias, key] of query.matchAll(/(pr_\d+):\s*pullRequest\(number:\s*\$(n\d+)\)/g)) {
				const num = variables[key];
				repository[alias] = {
					number: num,
					body: 'Refs #50',
					state: num === 103 ? 'MERGED' : 'OPEN',
					isDraft: num === 102,
					mergeable: 'MERGEABLE',
					mergeStateStatus: 'CLEAN',
					closingIssuesReferences: { nodes: [], pageInfo: done },
					commits: { nodes: [] },
					potentialMergeCommit: null,
				};
			}
			return Response.json({ data: { repository } });
		},
	});

	assert.deepEqual(await source.readPullRequestsByNumbers([]), []);
	assert.equal(calls, 0);

	const single = await source.readPullRequestsByNumbers([101, 101]);
	assert.equal(single.length, 1);
	assert.equal(single[0].number, 101);
	assert.equal(calls, 1);

	const competing = await source.readPullRequestsByNumbers([101, 102, 103]);
	assert.deepEqual(competing.map((pr) => [pr.number, pr.isDraft]), [[101, false], [102, true]]);
	assert.equal(calls, 2);
});

test('getProjectForIssues fetches only targeted issues without paginating all Project items', async () => {
	const done = { hasNextPage: false, endCursor: null };
	const queries = [];
	const options = PROJECT_STATUSES.map((name) => ({ id: `opt-${name}`, name }));
	const client = createProjectStatusClient({
		repository: REPO,
		token: 'fixture',
		fetchImpl: async (_url, init) => {
			const { query, variables } = JSON.parse(init.body);
			queries.push({ query, variables });
			assert.equal(query.includes('items(first:'), false, 'targeted lookup must not paginate full project items');
			if (query.includes('node(id: $id)')) {
				assert.equal(variables.id, 'I_50');
				assert.equal(variables.after, 'pi-p2');
				return Response.json({
					data: {
						node: {
							id: 'I_50',
							projectItems: {
								nodes: [
									{
										id: 'PVTI_50',
										project: { id: 'PVT_3' },
										fieldValues: { nodes: [{ name: 'In progress', field: { id: 'F_status', name: 'Status' } }] },
									},
								],
								pageInfo: done,
							},
						},
					},
				});
			}
			assert.deepEqual(variables.ids, ['I_50', 'I_51']);
			return Response.json({
				data: {
					user: {
						projectV2: {
							id: 'PVT_3',
							fields: { nodes: [{ __typename: 'ProjectV2SingleSelectField', id: 'F_status', name: 'Status', options }] },
						},
					},
					nodes: [
						{
							id: 'I_50',
							projectItems: {
								nodes: [
									{
										id: 'PVTI_other',
										project: { id: 'PVT_99' },
										fieldValues: { nodes: [] },
									},
								],
								pageInfo: { hasNextPage: true, endCursor: 'pi-p2' },
							},
						},
						{
							id: 'I_51',
							projectItems: {
								nodes: [],
								pageInfo: done,
							},
						},
					],
				},
			});
		},
	});

	const project = await client.getProjectForIssues(['I_50', 'I_51', 'I_50']);
	assert.equal(project.id, 'PVT_3');
	assert.equal(project.statusField.id, 'F_status');
	assert.equal(client.projectItemForIssue(project, 'I_50')?.id, 'PVTI_50');
	assert.equal(client.projectItemForIssue(project, 'I_51'), undefined);
	assert.equal(queries.length, 2);
});

test('setIssueStatusLabel tolerates 404 when Assign concurrently removes the previous status label', async () => {
	const calls = [];
	const client = createProjectStatusClient({
		repository: REPO,
		token: 'fixture',
		fetchImpl: async (url, init) => {
			calls.push([init.method, new URL(url).pathname]);
			if (init.method === 'POST') return new Response('{}', { status: 200 });
			if (init.method === 'DELETE') return new Response('{"message":"Label does not exist"}', { status: 404 });
			throw new Error(`Unexpected call: ${init.method} ${url}`);
		},
	});

	await client.setIssueStatusLabel(
		{ number: 50, labels: [{ name: 'Status: In progress' }] },
		'In review',
	);
	assert.deepEqual(calls, [
		['POST', '/repos/morshoto/framekit/issues/50/labels'],
		['DELETE', '/repos/morshoto/framekit/issues/50/labels/Status%3A%20In%20progress'],
	]);
});

test('reconcilePullRequestStatuses targets only competing PRs and isolates transitive neighbor issues', async () => {
	// PR 101 -> #50 (ready, In review)
	// PR 102 -> #50, #70 (draft, In progress)
	// PR 103 -> #70 (conflicting, Pending) — must NOT be fetched for PR 101 event, and #70 must NOT be mutated!
	// PR 104 -> #80 (ready) — unrelated, must NOT be fetched!
	const fetchedBatches = [];
	const readIssues = [];
	const updates = [];
	const source = {
		readOpenPullRequestIndex: async () => [
			{ number: 101, headRefOid: SHA_A, issueNumbers: [50] },
			{ number: 102, headRefOid: '2'.repeat(40), issueNumbers: [50, 70] },
			{ number: 103, headRefOid: '3'.repeat(40), issueNumbers: [70] },
			{ number: 104, headRefOid: '4'.repeat(40), issueNumbers: [80] },
		],
		readPullRequestsByNumbers: async (numbers) => {
			fetchedBatches.push(numbers);
			const snapshots = {
				101: { number: 101, issueNumbers: [50], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', isDraft: false, checks: [] },
				102: { number: 102, issueNumbers: [50, 70], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', isDraft: true, checks: [] },
			};
			return numbers.map((n) => snapshots[n]);
		},
		readOpenPullRequests: async () => {
			throw new Error('must not run full open PR scan');
		},
	};
	const project = { id: 'PVT_3', statusField: { id: 'F_status' }, options: new Map(), items: [] };
	const client = {
		getProject: async () => { throw new Error('must use getProjectForIssues when available'); },
		getProjectForIssues: async (ids) => {
			assert.deepEqual(ids, ['I_50']);
			return project;
		},
		readIssue: async (number) => {
			readIssues.push(number);
			return { number, node_id: `I_${number}`, state: 'open', labels: [{ name: 'Status: In progress' }] };
		},
		projectItemForIssue: (_p, nodeId) => ({
			id: `PVTI_${nodeId}`,
			fieldValues: { nodes: [{ field: { id: 'F_status' }, name: 'In progress' }] },
		}),
		setIssueStatusLabel: async (issue, status) => { updates.push(`label:${issue.number}:${status}`); },
		setProjectStatus: async (_p, item, status) => { updates.push(`board:${item}:${status}`); return true; },
	};
	const runGuard = {
		checkContinuity: async () => ({ safeForTargeted: true, reason: 'predecessor-succeeded', predecessorRunNumber: 10 }),
	};

	const summary = await reconcilePullRequestStatuses({
		client,
		source,
		eventName: 'pull_request_target',
		event: { action: 'ready_for_review', pull_request: { number: 101 } },
		repository: REPO,
		runGuard,
	});

	assert.equal(summary.mode, 'targeted');
	assert.deepEqual(fetchedBatches, [[101, 102]]);
	assert.deepEqual(readIssues, [50]);
	assert.deepEqual(updates, ['label:50:In review', 'board:PVTI_I_50:In review']);
});

test('reconcilePullRequestStatuses skips heavy reads for PRs with no linked issues', async () => {
	let heavyCalls = 0;
	let projectCalls = 0;
	const summary = await reconcilePullRequestStatuses({
		client: {
			getProject: async () => { projectCalls += 1; },
			getProjectForIssues: async () => { projectCalls += 1; },
			readIssue: async () => { projectCalls += 1; },
		},
		source: {
			readOpenPullRequestIndex: async () => [
				{ number: 101, headRefOid: SHA_A, issueNumbers: [] },
				{ number: 102, headRefOid: '2'.repeat(40), issueNumbers: [50] },
			],
			readPullRequestsByNumbers: async () => { heavyCalls += 1; return []; },
			readOpenPullRequests: async () => { heavyCalls += 1; return []; },
		},
		eventName: 'pull_request_target',
		event: { action: 'synchronize', pull_request: { number: 101 } },
		repository: REPO,
		runGuard: { checkContinuity: async () => ({ safeForTargeted: true, reason: 'predecessor-succeeded', predecessorRunNumber: 5 }) },
	});

	assert.equal(summary.mode, 'targeted');
	assert.deepEqual(summary.results, []);
	assert.equal(heavyCalls, 0);
	assert.equal(projectCalls, 0);
});

test('reconcilePullRequestStatuses escalates to full reconciliation when predecessor run was cancelled or runGuard is absent', async () => {
	let fullCalls = 0;
	const source = {
		readOpenPullRequestIndex: async () => { throw new Error('must not run targeted index when continuity fails'); },
		readPullRequestsByNumbers: async () => { throw new Error('must not run targeted read when continuity fails'); },
		readOpenPullRequests: async () => {
			fullCalls += 1;
			return [{ number: 101, issueNumbers: [50], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', isDraft: false, checks: [] }];
		},
	};
	const client = {
		getProjectForIssues: async () => ({ id: 'PVT_3', statusField: { id: 'F_status' }, options: new Map(), items: [] }),
		readIssue: async (number) => ({ number, node_id: `I_${number}`, state: 'open', labels: [{ name: 'Status: In review' }] }),
		projectItemForIssue: () => ({ id: 'PVTI_50', fieldValues: { nodes: [{ field: { id: 'F_status' }, name: 'In review' }] } }),
		setIssueStatusLabel: async () => {},
		setProjectStatus: async () => false,
	};

	const afterCancel = await reconcilePullRequestStatuses({
		client,
		source,
		eventName: 'pull_request_target',
		event: { action: 'synchronize', pull_request: { number: 101 } },
		repository: REPO,
		runGuard: { checkContinuity: async () => ({ safeForTargeted: false, reason: 'predecessor-cancelled' }) },
	});
	assert.equal(afterCancel.mode, 'full');
	assert.equal(afterCancel.reason, 'continuity:predecessor-cancelled');

	const noGuard = await reconcilePullRequestStatuses({
		client,
		source,
		eventName: 'pull_request_target',
		event: { action: 'synchronize', pull_request: { number: 101 } },
		repository: REPO,
	});
	assert.equal(noGuard.mode, 'full');
	assert.equal(noGuard.reason, 'no-run-guard');
	assert.equal(fullCalls, 2);
});

test('PR project status workflow grants read-only actions access and passes GITHUB_ACTIONS_TOKEN on default branch', () => {
	const workflow = load(readFileSync('.github/workflows/project-pr-status.yml', 'utf8'));
	assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
	assert.equal(workflow.concurrency.group, 'project-pr-status');
	assert.equal(workflow.concurrency['cancel-in-progress'], false);
	const syncStep = workflow.jobs.sync.steps.find((step) => step.run?.includes('scripts/sync-pr-project-status.mjs'));
	assert.equal(syncStep.env.GITHUB_ACTIONS_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
	assert.equal(syncStep.env.FRAMEKIT_PROJECT_TOKEN, '${{ secrets.GH_TOKEN_FRAMEKIT_PRJ }}');
	const checkoutStep = workflow.jobs.sync.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
	assert.equal(checkoutStep.with.ref, '${{ github.event.repository.default_branch }}');
	assert.equal(checkoutStep.with['persist-credentials'], false);
});

test('privileged PR status job uses pinned actions and only trusted inputs', () => {
	const workflow = load(readFileSync('.github/workflows/project-pr-status.yml', 'utf8'));
	assert.deepEqual(workflow.on, { workflow_dispatch: null });

	const job = workflow.jobs.sync;
	assert.deepEqual(Object.keys(workflow.jobs), ['sync']);
	assert.equal(job.permissions, undefined);
	assert.equal(job.env, undefined);
	assert.equal(workflow.env, undefined);
	const [token, checkout, setupNode, sync] = job.steps;
	assert.equal(job.steps.length, 4, 'only the token check, pinned setup, and trusted script may run');
	assert.equal(token.id, 'token');
	assert.deepEqual(token.env, { GH_TOKEN_FRAMEKIT_PRJ: '${{ secrets.GH_TOKEN_FRAMEKIT_PRJ }}' });
	assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/);
	assert.deepEqual(checkout.with, {
		repository: '${{ github.repository }}',
		ref: '${{ github.event.repository.default_branch }}',
		'persist-credentials': false,
	});
	assert.match(setupNode.uses, /^actions\/setup-node@[a-f0-9]{40}$/);
	assert.equal(setupNode.with.cache, undefined);
	assert.equal(setupNode.with['package-manager-cache'], false);
	assert.equal(sync.run, 'node scripts/sync-pr-project-status.mjs');
});

test('issue sync and manual backfill use the same trusted code boundary as PR status', () => {
	const workflow = load(readFileSync('.github/workflows/assign.yml', 'utf8'));
	const job = workflow.jobs['sync-project-status'];
	assert.deepEqual(job.permissions, { contents: 'read' });
	assert.doesNotMatch(job.if, /pull_request/);
	assert.match(job.if, /github\.event_name == 'workflow_dispatch'/);
	assert.match(job.if, /github\.event_name == 'issues'/);
	assert.equal(job.concurrency['cancel-in-progress'], false);
	const [guard, checkout, setup, sync] = job.steps;
	assert.equal(job.steps.length, 4);
	assert.equal(guard.id, 'token');
	assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/);
	assert.deepEqual(checkout.with, {
		repository: '${{ github.repository }}',
		ref: '${{ github.event.repository.default_branch }}',
		'persist-credentials': false,
	});
	assert.match(setup.uses, /^actions\/setup-node@[a-f0-9]{40}$/);
	assert.equal(setup.with['package-manager-cache'], false);
	assert.equal(sync.run, 'node scripts/sync-project-status.mjs');
	assert.equal(sync.env.FRAMEKIT_PROJECT_TOKEN, '${{ secrets.GH_TOKEN_FRAMEKIT_PRJ }}');
});
