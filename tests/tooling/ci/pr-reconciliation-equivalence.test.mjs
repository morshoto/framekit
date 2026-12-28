import assert from 'node:assert/strict';
import test from 'node:test';
import {
	createProjectStatusClient,
	PROJECT_STATUSES,
	syncIssueEvent,
} from '../../../scripts/sync-project-status.mjs';
import {
	createPullRequestStatusSource,
	createWorkflowRunGuard,
	reconcilePullRequestStatuses,
	syncPullRequestStatuses,
} from '../../../scripts/sync-pr-project-status.mjs';

const REPO = 'morshoto/framekit';
const PROJECT_ID = 'PVT_3';
const STATUS_FIELD_ID = 'F_status';
const STATUS_OPTIONS = PROJECT_STATUSES.map((name) => ({ id: `opt-${name}`, name }));
const sha = (n) => String(n).padStart(40, 'a');

/**
 * Deterministic in-memory GitHub GraphQL + REST simulator supporting:
 * - paginated open PRs, closingIssuesReferences, check contexts, and Project #3 items
 * - both legacy full-scan getProject() and targeted getProjectForIssues()
 * - workflow runs history (including concurrency cancellations and failures)
 * - exact request telemetry (GraphQL reads, REST reads, actions reads, mutations, pagination)
 */
function createGitHubSimulator({
	prs = [],
	issues = [],
	extraProjectItems = 0,
	prPageSize = 100,
	projectPageSize = 100,
	linkPageSize = 100,
	contextPageSize = 100,
	onLabelPost = null,
} = {}) {
	const prMap = new Map(prs.map((pr) => [pr.number, structuredClone(pr)]));
	const issueMap = new Map(issues.map((issue) => [issue.number, structuredClone(issue)]));
	const projectBoard = new Map();
	for (const issue of issues) {
		if (issue.inProject !== false) {
			projectBoard.set(issue.node_id, {
				itemId: `PVTI_${issue.number}`,
				status: issue.boardStatus ?? 'Backlog',
			});
		}
	}
	for (let i = 1; i <= extraProjectItems; i += 1) {
		projectBoard.set(`I_HIST_${i}`, { itemId: `PVTI_HIST_${i}`, status: 'Done' });
	}

	const workflowRuns = [{ id: 1, run_number: 1, status: 'completed', conclusion: 'success' }];
	let nextRunNumber = 2;

	const stats = {
		total: 0,
		graphqlReads: 0,
		graphqlMutations: 0,
		restIssueReads: 0,
		restActionsReads: 0,
		restLabelMutations: 0,
		paginationCalls: 0,
	};

	const resetStats = () => {
		for (const key of Object.keys(stats)) stats[key] = 0;
	};

	const paginate = (items, pageSize, after) => {
		const start = after ? Number(after) : 0;
		const slice = items.slice(start, start + pageSize);
		const next = start + pageSize;
		return {
			nodes: slice,
			pageInfo: {
				hasNextPage: next < items.length,
				endCursor: next < items.length ? String(next) : null,
			},
		};
	};

	const formatPr = (pr, includeHeavy) => {
		const closing = paginate(pr.closingIssues ?? [], linkPageSize, null);
		if (!includeHeavy) {
			return {
				number: pr.number,
				state: pr.state,
				body: pr.body ?? '',
				headRefOid: pr.headRefOid ?? sha(pr.number),
				closingIssuesReferences: closing,
			};
		}
		const headPage = paginate(pr.headContexts ?? [], contextPageSize, null);
		const mergePage = pr.mergeContexts ? paginate(pr.mergeContexts, contextPageSize, null) : null;
		return {
			number: pr.number,
			body: pr.body ?? '',
			state: pr.state,
			isDraft: Boolean(pr.isDraft),
			mergeable: pr.mergeable ?? 'MERGEABLE',
			mergeStateStatus: pr.mergeStateStatus ?? 'CLEAN',
			closingIssuesReferences: closing,
			commits: {
				nodes: [{ commit: { statusCheckRollup: { id: `head:${pr.number}`, contexts: headPage } } }],
			},
			potentialMergeCommit: mergePage
				? { statusCheckRollup: { id: `merge:${pr.number}`, contexts: mergePage } }
				: null,
		};
	};

	const fetchImpl = async (input, init = {}) => {
		const url = new URL(String(input));
		const method = init.method ?? 'GET';
		stats.total += 1;

		if (url.pathname.endsWith('/graphql')) {
			const { query, variables = {} } = JSON.parse(String(init.body));
			const isMutation = /^\s*mutation\b/.test(query);
			if (isMutation) {
				stats.graphqlMutations += 1;
				if (query.includes('updateProjectV2ItemFieldValue')) {
					const option = STATUS_OPTIONS.find((opt) => opt.id === variables.option);
					for (const entry of projectBoard.values()) {
						if (entry.itemId === variables.item) entry.status = option.name;
					}
					return Response.json({
						data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.item } } },
					});
				}
				throw new Error(`Unhandled GraphQL mutation: ${query}`);
			}

			stats.graphqlReads += 1;
			if (variables.after) stats.paginationCalls += 1;

			// 1. Open PR list or lightweight index
			if (query.includes('pullRequests(first:100,states:OPEN')) {
				const openPrs = [...prMap.values()].filter((pr) => pr.state === 'OPEN');
				const page = paginate(openPrs, prPageSize, variables.after);
				const wantsIndex = query.includes('headRefOid');
				return Response.json({
					data: {
						repository: {
							pullRequests: {
								nodes: page.nodes.map((pr) => (wantsIndex ? formatPr(pr, false) : { number: pr.number })),
								pageInfo: page.pageInfo,
							},
						},
					},
				});
			}

			// 2. Paginated closingIssuesReferences
			if (query.includes('closingIssuesReferences(first:100,after:$after)')) {
				const pr = prMap.get(variables.number);
				const page = paginate(pr?.closingIssues ?? [], linkPageSize, variables.after);
				return Response.json({
					data: { repository: { pullRequest: { closingIssuesReferences: page } } },
				});
			}

			// 3. Paginated StatusCheckRollup contexts
			if (query.includes('... on StatusCheckRollup')) {
				const [kind, numStr] = String(variables.id).split(':');
				const pr = prMap.get(Number(numStr));
				const list = kind === 'merge' ? (pr?.mergeContexts ?? []) : (pr?.headContexts ?? []);
				return Response.json({
					data: { node: { contexts: paginate(list, contextPageSize, variables.after) } },
				});
			}

			// 4. Batched aliased pullRequest snapshots
			if (/\bpr_0:\s*pullRequest\(/.test(query)) {
				const repository = {};
				for (const [, alias, key] of query.matchAll(/(pr_\d+):\s*pullRequest\(number:\s*\$(n\d+)\)/g)) {
					const pr = prMap.get(variables[key]);
					repository[alias] = pr ? formatPr(pr, true) : null;
				}
				return Response.json({ data: { repository } });
			}

			// 5. Single pullRequest (either links-only or full snapshot)
			if (query.includes('pullRequest(number:$number)')) {
				const pr = prMap.get(variables.number);
				const heavy = query.includes('statusCheckRollup');
				return Response.json({
					data: { repository: { pullRequest: pr ? formatPr(pr, heavy) : null } },
				});
			}

			// 6. Targeted Project #3 metadata + nodes(ids)
			if (query.includes('nodes(ids: $ids)')) {
				const nodes = (variables.ids ?? []).map((id) => {
					const entry = projectBoard.get(id);
					return {
						id,
						projectItems: {
							nodes: entry
								? [{
									id: entry.itemId,
									project: { id: PROJECT_ID },
									fieldValues: { nodes: [{ name: entry.status, field: { id: STATUS_FIELD_ID, name: 'Status' } }] },
								}]
								: [],
							pageInfo: { hasNextPage: false, endCursor: null },
						},
					};
				});
				const data = { nodes };
				if (query.includes('projectV2(number: $number)')) {
					data.user = {
						projectV2: {
							id: PROJECT_ID,
							fields: { nodes: [{ __typename: 'ProjectV2SingleSelectField', id: STATUS_FIELD_ID, name: 'Status', options: STATUS_OPTIONS }] },
						},
					};
				}
				return Response.json({ data });
			}

			// 7. Full Project #3 scan (legacy getProject)
			if (query.includes('projectV2(number: $number)')) {
				const allItems = [...projectBoard.entries()].map(([contentId, entry]) => ({
					id: entry.itemId,
					fieldValues: { nodes: [{ name: entry.status, field: { id: STATUS_FIELD_ID, name: 'Status' } }] },
					content: { id: contentId },
				}));
				const page = paginate(allItems, projectPageSize, variables.after);
				return Response.json({
					data: {
						user: {
							projectV2: {
								id: PROJECT_ID,
								fields: { nodes: [{ __typename: 'ProjectV2SingleSelectField', id: STATUS_FIELD_ID, name: 'Status', options: STATUS_OPTIONS }] },
								items: page,
							},
						},
					},
				});
			}

			throw new Error(`Unhandled GraphQL query: ${query}`);
		}

		// Workflow runs REST API
		if (url.pathname.includes('/actions/workflows/')) {
			stats.restActionsReads += 1;
			return Response.json({ workflow_runs: [...workflowRuns].reverse().slice(0, 20) });
		}

		// Issue labels REST mutations
		const labelDeleteMatch = url.pathname.match(/\/issues\/(\d+)\/labels\/(.+)$/);
		if (method === 'DELETE' && labelDeleteMatch) {
			stats.restLabelMutations += 1;
			const issue = issueMap.get(Number(labelDeleteMatch[1]));
			const labelName = decodeURIComponent(labelDeleteMatch[2]);
			if (!issue || !issue.labels.includes(labelName)) {
				return Response.json({ message: 'Label does not exist' }, { status: 404 });
			}
			issue.labels = issue.labels.filter((name) => name !== labelName);
			return new Response(null, { status: 204 });
		}

		const labelPostMatch = url.pathname.match(/\/issues\/(\d+)\/labels$/);
		if (method === 'POST' && labelPostMatch) {
			stats.restLabelMutations += 1;
			const issue = issueMap.get(Number(labelPostMatch[1]));
			const { labels } = JSON.parse(String(init.body));
			for (const name of labels) {
				if (!issue.labels.includes(name)) issue.labels.push(name);
			}
			if (onLabelPost) await onLabelPost(issue, labels);
			return Response.json(issue.labels.map((name) => ({ name })));
		}

		// Issue REST read
		const issueGetMatch = url.pathname.match(/\/issues\/(\d+)$/);
		if (method === 'GET' && issueGetMatch) {
			stats.restIssueReads += 1;
			const issue = issueMap.get(Number(issueGetMatch[1]));
			if (!issue) return new Response('', { status: 404 });
			return Response.json({
				number: issue.number,
				node_id: issue.node_id,
				state: issue.state,
				...(issue.isPullRequest ? { pull_request: {} } : {}),
				labels: issue.labels.map((name) => ({ name })),
			});
		}

		throw new Error(`Unhandled REST request: ${method} ${url.pathname}`);
	};

	const recordRun = (conclusion) => {
		const runNumber = nextRunNumber++;
		workflowRuns.push({ id: runNumber, run_number: runNumber, status: 'completed', conclusion });
		return runNumber;
	};

	const startRun = () => {
		const runNumber = nextRunNumber++;
		const run = { id: runNumber, run_number: runNumber, status: 'in_progress', conclusion: null };
		workflowRuns.push(run);
		return {
			runId: run.id,
			runNumber: run.run_number,
			finish: (conclusion = 'success') => {
				run.status = 'completed';
				run.conclusion = conclusion;
			},
		};
	};

	const snapshotState = () => Object.fromEntries(
		[...issueMap.values()]
			.sort((a, b) => a.number - b.number)
			.map((issue) => [
				issue.number,
				{
					state: issue.state,
					labels: [...issue.labels].sort(),
					board: projectBoard.get(issue.node_id)?.status ?? null,
				},
			]),
	);

	return { prMap, issueMap, projectBoard, workflowRuns, stats, resetStats, fetchImpl, recordRun, startRun, snapshotState };
}

function makeIssue(number, { state = 'open', status = 'Backlog', inProject = true, isPullRequest = false } = {}) {
	return {
		number,
		node_id: `I_${number}`,
		state,
		labels: status ? [`Status: ${status}`] : [],
		boardStatus: status,
		inProject,
		isPullRequest,
	};
}

function makePr(number, {
	state = 'OPEN',
	body = '',
	isDraft = false,
	mergeable = 'MERGEABLE',
	mergeStateStatus = 'CLEAN',
	closingIssues = [],
	headContexts = [],
	mergeContexts = null,
	headRefOid = sha(number),
} = {}) {
	return { number, state, body, isDraft, mergeable, mergeStateStatus, closingIssues, headContexts, mergeContexts, headRefOid };
}

function createHarness(sim) {
	const client = createProjectStatusClient({ repository: REPO, token: 'fixture', fetchImpl: sim.fetchImpl });
	const source = createPullRequestStatusSource({ repository: REPO, token: 'fixture', fetchImpl: sim.fetchImpl });
	const runEvent = async ({ eventName, event, runAttempt = 1 }) => {
		const active = sim.startRun();
		const runGuard = createWorkflowRunGuard({
			repository: REPO,
			token: 'actions-token',
			runId: active.runId,
			runNumber: active.runNumber,
			runAttempt,
			fetchImpl: sim.fetchImpl,
			log: () => {},
		});
		try {
			const summary = await reconcilePullRequestStatuses({
				client,
				source,
				eventName,
				event,
				repository: REPO,
				runGuard,
			});
			active.finish('success');
			return summary;
		} catch (error) {
			active.finish('failure');
			throw error;
		}
	};
	return { client, source, runEvent };
}

test('incremental reconciliation matches full reconciliation across edits, competing PRs, close/reopen, reruns, and stale events', async () => {
	const buildInitial = () => ({
		issues: [
			makeIssue(50, { status: 'Backlog' }),
			makeIssue(51, { status: 'Backlog' }),
			makeIssue(52, { status: 'Backlog' }),
			makeIssue(53, { status: 'Done', state: 'closed' }),
			makeIssue(54, { status: 'In progress' }),
		],
		prs: [
			makePr(101, { body: 'Refs #50', isDraft: true }),
			makePr(102, { body: 'Refs #50', isDraft: false }),
			makePr(103, { body: 'Unrelated', closingIssues: [{ number: 52, repository: { nameWithOwner: REPO } }], mergeStateStatus: 'BEHIND' }),
			makePr(104, { body: 'Refs #52 #53', isDraft: false }),
		],
	});

	const incrementalSim = createGitHubSimulator(buildInitial());
	const fullSim = createGitHubSimulator(buildInitial());
	const inc = createHarness(incrementalSim);
	const full = createHarness(fullSim);

	// Synchronize both starting states via initial full dispatch.
	await inc.runEvent({ eventName: 'workflow_dispatch', event: {} });
	await full.runEvent({ eventName: 'workflow_dispatch', event: {} });
	assert.deepEqual(incrementalSim.snapshotState(), fullSim.snapshotState());

	const applyMutation = (fn) => {
		fn(incrementalSim);
		fn(fullSim);
	};

	const assertEquivalent = async (eventName, event, expectedMode) => {
		const summary = await inc.runEvent({ eventName, event });
		await full.runEvent({ eventName: 'workflow_dispatch', event: {} });
		assert.equal(summary.mode, expectedMode, `expected ${expectedMode} for ${eventName}`);
		assert.deepEqual(incrementalSim.snapshotState(), fullSim.snapshotState());
		return summary;
	};

	// 1. Competing PR fails a required check -> Pending wins over In review.
	applyMutation((sim) => {
		sim.prMap.get(101).headContexts = [
			{ __typename: 'CheckRun', name: 'CI', databaseId: 1, status: 'COMPLETED', conclusion: 'FAILURE', required: true },
		];
	});
	await assertEquivalent('workflow_run', { action: 'completed', workflow_run: { head_sha: sha(101), pull_requests: [{ number: 101 }] } }, 'targeted');
	assert.equal(incrementalSim.snapshotState()[50].board, 'Pending');

	// 2. Required-check rerun succeeds on test-merge commit -> beats stale head failure.
	applyMutation((sim) => {
		sim.prMap.get(101).mergeContexts = [
			{ __typename: 'CheckRun', name: 'CI', databaseId: 2, status: 'COMPLETED', conclusion: 'SUCCESS', required: true },
			{ __typename: 'CheckRun', name: 'Optional', databaseId: 3, status: 'COMPLETED', conclusion: 'FAILURE', required: false },
		];
	});
	await assertEquivalent('workflow_run', { action: 'completed', workflow_run: { head_sha: sha(101), pull_requests: [] } }, 'targeted');
	assert.equal(incrementalSim.snapshotState()[50].board, 'In review');

	// 3. PR #101 becomes Pending, then edits body to move from #50 -> #51.
	//    #50 still has competing PR #102 (In review); #51 gets Pending from PR #101.
	applyMutation((sim) => {
		sim.prMap.get(101).mergeable = 'CONFLICTING';
		sim.prMap.get(101).body = 'Refs #51';
	});
	await assertEquivalent('pull_request_target', {
		action: 'edited',
		pull_request: { number: 101, body: 'Refs #51' },
		changes: { body: { from: 'Refs #50' } },
	}, 'targeted');
	assert.equal(incrementalSim.snapshotState()[50].board, 'In review');
	assert.equal(incrementalSim.snapshotState()[51].board, 'Pending');

	// 4. Close PR #103 (sidebar-only closing link to #52, which was Pending).
	//    Competing PR #104 (In review) must now take over #52!
	applyMutation((sim) => {
		sim.prMap.get(103).state = 'CLOSED';
	});
	await assertEquivalent('pull_request_target', {
		action: 'closed',
		pull_request: { number: 103, body: 'Unrelated' },
	}, 'targeted');
	assert.equal(incrementalSim.snapshotState()[52].board, 'In review');

	// 5. Close PR #101 (sole PR for #51) -> #51 keeps its existing status (no-open-PR policy).
	applyMutation((sim) => {
		sim.prMap.get(101).state = 'CLOSED';
	});
	await assertEquivalent('pull_request_target', {
		action: 'closed',
		pull_request: { number: 101, body: 'Refs #51' },
	}, 'targeted');
	assert.equal(incrementalSim.snapshotState()[51].board, 'Pending');

	// 6. Reopen PR #101 as clean draft -> #51 transitions to In progress.
	applyMutation((sim) => {
		const pr = sim.prMap.get(101);
		pr.state = 'OPEN';
		pr.isDraft = true;
		pr.mergeable = 'MERGEABLE';
		pr.mergeStateStatus = 'CLEAN';
	});
	await assertEquivalent('pull_request_target', {
		action: 'reopened',
		pull_request: { number: 101, body: 'Refs #51' },
	}, 'targeted');
	assert.equal(incrementalSim.snapshotState()[51].board, 'In progress');

	// 7. Stale / out-of-order event: PR #101 was already ready (In review) when an older draft webhook arrives.
	applyMutation((sim) => {
		sim.prMap.get(101).isDraft = false;
	});
	await assertEquivalent('pull_request_target', {
		action: 'converted_to_draft',
		pull_request: { number: 101, draft: true, body: 'Refs #51' },
	}, 'targeted');
	assert.equal(incrementalSim.snapshotState()[51].board, 'In review');

	// 8. Commit status event matching PR #102 headRefOid vs unmatched SHA fallback.
	applyMutation((sim) => {
		sim.prMap.get(102).headContexts = [
			{ __typename: 'StatusContext', name: 'ci/ext', createdAt: '2026-12-07T00:00:00Z', state: 'FAILURE', required: true },
		];
	});
	await assertEquivalent('status', { sha: sha(102) }, 'targeted');
	assert.equal(incrementalSim.snapshotState()[50].board, 'Pending');

	await assertEquivalent('status', { sha: 'f'.repeat(40) }, 'full');
	// Closed issue #53 stayed Done throughout every transition.
	assert.equal(incrementalSim.snapshotState()[53].board, 'Done');
	assert.deepEqual(incrementalSim.snapshotState()[53].labels, ['Status: Done']);
});

test('coalesced/cancelled runs, missed events, and delayed mergeability converge deterministically', async () => {
	const sim = createGitHubSimulator({
		issues: [makeIssue(50), makeIssue(51), makeIssue(52)],
		prs: [
			makePr(101, { body: 'Refs #50', isDraft: true }),
			makePr(102, { body: 'Refs #51', isDraft: true }),
			makePr(103, { body: 'Refs #52', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
		],
	});
	const harness = createHarness(sim);
	await harness.runEvent({ eventName: 'workflow_dispatch', event: {} });

	// PR #101 becomes ready, PR #102 becomes ready; concurrency queue cancels PR #101's run!
	sim.prMap.get(101).isDraft = false;
	sim.prMap.get(102).isDraft = false;
	sim.recordRun('cancelled'); // Represents PR #101's coalesced run.

	// Next run is for PR #102 only, but detects cancelled predecessor -> escalates to full -> BOTH #50 and #51 converge!
	const recovered = await harness.runEvent({
		eventName: 'pull_request_target',
		event: { action: 'ready_for_review', pull_request: { number: 102 } },
	});
	assert.equal(recovered.mode, 'full');
	assert.equal(recovered.reason, 'continuity:predecessor-cancelled');
	assert.equal(sim.snapshotState()[50].board, 'In review');
	assert.equal(sim.snapshotState()[51].board, 'In review');

	// Delayed mergeability on PR #103 resolves to CONFLICTING without emitting a webhook -> schedule converges it.
	sim.prMap.get(103).mergeable = 'CONFLICTING';
	sim.prMap.get(103).mergeStateStatus = 'DIRTY';
	const scheduled = await harness.runEvent({ eventName: 'schedule', event: {} });
	assert.equal(scheduled.mode, 'full');
	assert.equal(scheduled.reason, 'scheduled-repair');
	assert.equal(sim.snapshotState()[52].board, 'Pending');
});

test('pagination across PRs, links, checks, and project items matches full reconciliation', async () => {
	const prs = Array.from({ length: 7 }, (_, i) => makePr(200 + i, {
		body: i === 0 ? '' : `Refs #${300 + i}`,
		closingIssues: i === 0
			? [
				{ number: 300, repository: { nameWithOwner: REPO } },
				{ number: 310, repository: { nameWithOwner: REPO } },
				{ number: 311, repository: { nameWithOwner: REPO } },
			]
			: [],
		headContexts: i === 0
			? [
				{ __typename: 'CheckRun', name: 'c1', databaseId: 1, status: 'COMPLETED', conclusion: 'SUCCESS', required: true },
				{ __typename: 'CheckRun', name: 'c2', databaseId: 2, status: 'COMPLETED', conclusion: 'SUCCESS', required: true },
				{ __typename: 'CheckRun', name: 'c3', databaseId: 3, status: 'COMPLETED', conclusion: 'FAILURE', required: true },
			]
			: [],
	}));
	const issues = [300, 301, 302, 303, 304, 305, 306, 310, 311].map((n) => makeIssue(n));

	const simA = createGitHubSimulator({ prs, issues, prPageSize: 2, linkPageSize: 1, contextPageSize: 1, projectPageSize: 2 });
	const simB = createGitHubSimulator({ prs, issues, prPageSize: 2, linkPageSize: 1, contextPageSize: 1, projectPageSize: 2 });
	const a = createHarness(simA);
	const b = createHarness(simB);

	const summary = await a.runEvent({
		eventName: 'pull_request_target',
		event: { action: 'synchronize', pull_request: { number: 200 } },
	});
	await b.runEvent({ eventName: 'workflow_dispatch', event: {} });

	assert.equal(summary.mode, 'targeted');
	assert.deepEqual(summary.fetchedPullRequests, [200]);
	for (const num of [300, 310, 311]) {
		assert.equal(simA.snapshotState()[num].board, 'Pending');
		assert.deepEqual(simA.snapshotState()[num], simB.snapshotState()[num]);
	}
	assert.ok(simA.stats.paginationCalls >= 4, `expected paginated reads, got ${simA.stats.paginationCalls}`);
});

test('concurrent Assign sync on labeled/closed issues avoids crashes, stale overwrites, and feedback loops', async () => {
	let assignTriggered = 0;
	let sim;
	sim = createGitHubSimulator({
		issues: [makeIssue(50, { status: 'In progress' }), makeIssue(51, { status: 'In review' })],
		prs: [
			makePr(101, { body: 'Refs #50', isDraft: false }),
			makePr(102, { body: 'Refs #51', isDraft: false }),
		],
		onLabelPost: async (issue, added) => {
			assignTriggered += 1;
			// Simulate Assign's sync-project-status running immediately on `issues: labeled`
			// and removing the previous status label before sync-pr-project-status sends DELETE.
			const assignClient = createProjectStatusClient({ repository: REPO, token: 'fixture', fetchImpl: sim.fetchImpl });
			await syncIssueEvent({
				client: assignClient,
				issue: { number: issue.number, node_id: issue.node_id, state: issue.state },
				action: 'labeled',
				eventLabel: added[0],
			});
		},
	});
	const harness = createHarness(sim);

	const first = await harness.runEvent({
		eventName: 'pull_request_target',
		event: { action: 'ready_for_review', pull_request: { number: 101 } },
	});
	assert.equal(first.mode, 'targeted');
	assert.equal(assignTriggered, 1);
	assert.deepEqual(sim.snapshotState()[50].labels, ['Status: In review']);
	assert.equal(sim.snapshotState()[50].board, 'In review');

	// Re-running on already-aligned issue #51 causes ZERO label or board mutations (no feedback loop).
	sim.resetStats();
	assignTriggered = 0;
	await harness.runEvent({
		eventName: 'pull_request_review',
		event: { action: 'submitted', pull_request: { number: 102 } },
	});
	assert.equal(assignTriggered, 0);
	assert.equal(sim.stats.restLabelMutations, 0);
	assert.equal(sim.stats.graphqlMutations, 0);

	// If issue #50 is closed concurrently, Assign enforces Done and subsequent PR runs never reopen it.
	sim.issueMap.get(50).state = 'closed';
	const assignClient = createProjectStatusClient({ repository: REPO, token: 'fixture', fetchImpl: sim.fetchImpl });
	await syncIssueEvent({
		client: assignClient,
		issue: { number: 50, node_id: 'I_50', state: 'closed' },
		action: 'closed',
	});
	sim.resetStats();
	await harness.runEvent({
		eventName: 'pull_request_target',
		event: { action: 'synchronize', pull_request: { number: 101 } },
	});
	assert.equal(sim.snapshotState()[50].board, 'Done');
	assert.deepEqual(sim.snapshotState()[50].labels, ['Status: Done']);
	assert.equal(sim.stats.restLabelMutations, 0);
	assert.equal(sim.stats.graphqlMutations, 0);
});

test('representative 35-PR fixture and 20-event burst demonstrate substantial API reduction without hiding failures', async () => {
	const makeFixture = () => ({
		issues: Array.from({ length: 35 }, (_, i) => makeIssue(1000 + i, { status: 'In progress' })),
		prs: [
			...Array.from({ length: 34 }, (_, i) => makePr(500 + i, { body: `Refs #${1000 + i}`, isDraft: true })),
			makePr(534, { body: 'Chore PR with no issue links', isDraft: false }),
		],
		extraProjectItems: 265, // 300 total items -> 3 pages for full Project #3 scan
	});

	// Baseline simulator mimicking pre-#915 main: unbatched PR reads (1 per PR) + full getProject() + all readIssue().
	const runBaselineEvent = async (sim) => {
		const client = createProjectStatusClient({ repository: REPO, token: 'fixture', fetchImpl: sim.fetchImpl });
		const legacyClient = {
			getProject: () => client.getProject(),
			readIssue: (n, opts) => client.readIssue(n, opts),
			projectItemForIssue: (p, id) => client.projectItemForIssue(p, id),
			setIssueStatusLabel: (i, s) => client.setIssueStatusLabel(i, s),
			setProjectStatus: (p, id, s, prev) => client.setProjectStatus(p, id, s, prev),
		};
		const source = {
			readOpenPullRequests: async () => {
				const raw = createPullRequestStatusSource({ repository: REPO, token: 'fixture', fetchImpl: sim.fetchImpl });
				// Read open PR numbers via 1 query, then 1 individual query per PR (pre-#915 main behavior).
				const list = await sim.fetchImpl('https://api.github.com/graphql', {
					method: 'POST',
					body: JSON.stringify({
						query: 'query($owner:String!, $name:String!, $after:String) { repository(owner:$owner,name:$name) { pullRequests(first:100,states:OPEN,after:$after) { nodes { number } pageInfo { hasNextPage endCursor } } } }',
						variables: { owner: 'morshoto', name: 'framekit', after: null },
					}),
				}).then((r) => r.json());
				const snapshots = [];
				for (const { number } of list.data.repository.pullRequests.nodes) {
					const single = await raw.readPullRequestsByNumbers([number]);
					snapshots.push(...single);
				}
				return snapshots;
			},
		};
		return syncPullRequestStatuses({ client: legacyClient, source });
	};

	// Scenario A: single attributable PR update (PR #500 draft -> ready)
	const baseSimA = createGitHubSimulator(makeFixture());
	const candSimA = createGitHubSimulator(makeFixture());
	baseSimA.prMap.get(500).isDraft = false;
	candSimA.prMap.get(500).isDraft = false;

	await runBaselineEvent(baseSimA);
	const candA = createHarness(candSimA);
	const resA = await candA.runEvent({
		eventName: 'pull_request_target',
		event: { action: 'ready_for_review', pull_request: { number: 500 } },
	});

	assert.equal(resA.mode, 'targeted');
	assert.deepEqual(candSimA.snapshotState(), baseSimA.snapshotState());
	assert.ok(baseSimA.stats.total >= 70, `expected >= 70 baseline requests, got ${baseSimA.stats.total}`);
	assert.ok(candSimA.stats.total <= 10, `expected <= 10 candidate requests, got ${candSimA.stats.total}`);

	// Scenario B: unlinked PR update (PR #534 chore PR)
	const baseSimB = createGitHubSimulator(makeFixture());
	const candSimB = createGitHubSimulator(makeFixture());
	await runBaselineEvent(baseSimB);
	const candB = createHarness(candSimB);
	const resB = await candB.runEvent({
		eventName: 'pull_request_target',
		event: { action: 'synchronize', pull_request: { number: 534 } },
	});
	assert.equal(resB.mode, 'targeted');
	assert.deepEqual(candSimB.snapshotState(), baseSimB.snapshotState());
	assert.ok(candSimB.stats.total <= 3, `expected <= 3 requests for unlinked PR, got ${candSimB.stats.total}`);

	// Scenario C: 20-event burst with 5 concurrency cancellations, 1 failure, 1 main push, and 1 schedule
	const baseSimC = createGitHubSimulator(makeFixture());
	const candSimC = createGitHubSimulator(makeFixture());
	const candC = createHarness(candSimC);

	const burst = [
		{ mutate: (s) => { s.prMap.get(500).isDraft = false; }, eventName: 'pull_request_target', event: { action: 'ready_for_review', pull_request: { number: 500 } } },
		{ mutate: (s) => { s.prMap.get(501).isDraft = false; }, eventName: 'pull_request_target', event: { action: 'ready_for_review', pull_request: { number: 501 } } },
		{ mutate: (s) => { s.prMap.get(502).mergeStateStatus = 'BEHIND'; }, cancelled: true },
		{ mutate: (s) => { s.prMap.get(503).isDraft = false; }, eventName: 'workflow_run', event: { action: 'completed', workflow_run: { head_sha: sha(503), pull_requests: [{ number: 503 }] } } },
		{ mutate: () => {}, eventName: 'pull_request_review', event: { action: 'submitted', pull_request: { number: 500 } } },
		{ mutate: () => {}, eventName: 'pull_request_review_comment', event: { action: 'created', pull_request: { number: 501 } } },
		{ mutate: (s) => { s.prMap.get(504).mergeable = 'CONFLICTING'; }, cancelled: true },
		{ mutate: (s) => { s.prMap.get(505).isDraft = false; }, cancelled: true },
		{ mutate: (s) => { s.prMap.get(506).isDraft = false; }, eventName: 'pull_request_target', event: { action: 'ready_for_review', pull_request: { number: 506 } } },
		{ mutate: () => {}, eventName: 'pull_request_target', event: { action: 'synchronize', pull_request: { number: 534 } } },
		{ mutate: (s) => { s.prMap.get(507).isDraft = false; }, eventName: 'workflow_run', event: { action: 'completed', workflow_run: { head_sha: sha(507), pull_requests: [] } } },
		{ mutate: (s) => { s.prMap.get(508).headContexts = [{ __typename: 'StatusContext', name: 'ext', createdAt: '2026-12-07T00:00:00Z', state: 'FAILURE', required: true }]; }, eventName: 'status', event: { sha: sha(508) } },
		{ mutate: (s) => { s.prMap.get(509).isDraft = false; }, failedPrior: true },
		{ mutate: (s) => { s.prMap.get(510).isDraft = false; }, eventName: 'pull_request_target', event: { action: 'ready_for_review', pull_request: { number: 510 } } },
		{ mutate: () => {}, eventName: 'pull_request_review_comment', event: { action: 'created', pull_request: { number: 534 } } },
		{ mutate: (s) => { s.prMap.get(511).isDraft = false; }, cancelled: true },
		{ mutate: (s) => { s.prMap.get(512).isDraft = false; }, cancelled: true },
		{ mutate: (s) => { s.prMap.get(513).isDraft = false; }, eventName: 'workflow_run', event: { action: 'completed', workflow_run: { head_sha: sha(513), pull_requests: [{ number: 513 }] } } },
		{ mutate: (s) => { s.prMap.get(514).mergeStateStatus = 'BEHIND'; }, eventName: 'push', event: { ref: 'refs/heads/main' } },
		{ mutate: () => {}, eventName: 'schedule', event: {} },
	];

	for (const step of burst) {
		step.mutate(baseSimC);
		step.mutate(candSimC);
		if (step.cancelled) {
			candSimC.recordRun('cancelled');
			continue;
		}
		if (step.failedPrior) {
			candSimC.recordRun('failure');
			continue;
		}
		await runBaselineEvent(baseSimC);
		await candC.runEvent({ eventName: step.eventName, event: step.event });
	}

	assert.deepEqual(candSimC.snapshotState(), baseSimC.snapshotState());
	assert.ok(candSimC.stats.total < baseSimC.stats.total * 0.4,
		`expected >60% burst request reduction (baseline=${baseSimC.stats.total}, candidate=${candSimC.stats.total})`);

	// Scenario D: API failures are never hidden in targeted mode.
	const failingSource = createPullRequestStatusSource({
		repository: REPO,
		token: 'fixture',
		fetchImpl: async () => new Response('{"message":"forbidden"}', { status: 403 }),
	});
	await assert.rejects(
		reconcilePullRequestStatuses({
			client: createProjectStatusClient({ repository: REPO, token: 'fixture', fetchImpl: candSimA.fetchImpl }),
			source: failingSource,
			eventName: 'pull_request_target',
			event: { action: 'synchronize', pull_request: { number: 500 } },
			repository: REPO,
			runGuard: { checkContinuity: async () => ({ safeForTargeted: true, reason: 'predecessor-succeeded', predecessorRunNumber: 2 }) },
		}),
		/GITHUB_GRAPHQL_REQUEST_FAILED/,
	);
});
