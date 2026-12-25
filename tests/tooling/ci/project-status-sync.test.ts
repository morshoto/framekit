import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	backfillStatus,
	chooseIssueStatus,
	PROJECT_STATUSES,
	createProjectStatusClient,
	statusFromLabel,
	statusLabelChanges,
	backfillProject,
	syncIssueEvent,
} from '../../../scripts/sync-project-status.mjs';
import {
	choosePullRequestStatus,
	createPullRequestStatusSource,
	extractLinkedIssueNumbers,
	syncPullRequestStatuses,
} from '../../../scripts/sync-pr-project-status.mjs';

test('draft PRs select progress and ready PRs select review', () => {
	const pr = {
		mergeable: 'MERGEABLE',
		mergeStateStatus: 'CLEAN',
		isDraft: true,
		checks: [],
	};
	assert.equal(choosePullRequestStatus(pr), 'In progress');
	assert.equal(
		choosePullRequestStatus({ ...pr, isDraft: false }),
		'In review',
	);
});

test('only failed required CI, conflicts, or behind branches select Pending', () => {
	const pr = {
		mergeable: 'MERGEABLE',
		mergeStateStatus: 'BLOCKED',
		isDraft: false,
		checks: [],
	};
	for (const mergeStateStatus of ['DIRTY', 'BEHIND']) {
		assert.equal(
			choosePullRequestStatus({ ...pr, mergeStateStatus }),
			'Pending',
		);
	}
	assert.equal(
		choosePullRequestStatus({ ...pr, mergeable: 'CONFLICTING' }),
		'Pending',
	);
	for (const conclusion of [
		'FAILURE',
		'CANCELLED',
		'TIMED_OUT',
		'ACTION_REQUIRED',
		'STARTUP_FAILURE',
		'STALE',
	]) {
		assert.equal(
			choosePullRequestStatus({
				...pr,
				checks: [{ required: true, status: 'COMPLETED', conclusion }],
			}),
			'Pending',
		);
	}
	assert.equal(
		choosePullRequestStatus({
			...pr,
			checks: [{ required: true, state: 'ERROR' }],
		}),
		'Pending',
	);
	assert.equal(
		choosePullRequestStatus({
			...pr,
			checks: [{ required: true, state: 'FAILURE' }],
		}),
		'Pending',
	);
	for (const check of [
		{ required: true, status: 'IN_PROGRESS' },
		{ required: true, state: 'PENDING' },
		{ required: false, status: 'COMPLETED', conclusion: 'FAILURE' },
		{ required: true, status: 'COMPLETED', conclusion: 'SUCCESS' },
		{ required: true, status: 'COMPLETED', conclusion: 'SKIPPED' },
		{ required: true, status: 'COMPLETED', conclusion: 'NEUTRAL' },
	]) {
		assert.equal(
			choosePullRequestStatus({ ...pr, checks: [check] }),
			'In review',
		);
	}
});

test('issue references include Refs and closing links but exclude other repositories', () => {
	const body = [
		'Refs #723; closes #724. morshoto/framekit#725',
		'https://github.com/morshoto/framekit/issues/726',
		'other/repo#99 https://github.com/other/repo/issues/98 #723',
		'#99999999999999999999999',
	].join('\n');
	assert.deepEqual(
		extractLinkedIssueNumbers(body, 'morshoto/framekit'),
		[723, 724, 725, 726],
	);
});

test('missing reference targets are skipped without hiding real API failures', async () => {
	const client = createProjectStatusClient({
		repository: 'morshoto/framekit',
		token: 'fixture',
		fetchImpl: async () => new Response('', { status: 404 }),
	});
	assert.equal(await client.readIssue(999, { allowNotFound: true }), null);
	await assert.rejects(client.readIssue(999), /GITHUB_API_REQUEST_FAILED/);
});

test('project reads retry transient gateway failures but do not retry writes or permanent errors', async () => {
	let calls = 0;
	const client = createProjectStatusClient({
		repository: 'morshoto/framekit',
		token: 'fixture',
		sleep: async () => {},
		fetchImpl: async () =>
			++calls === 1
				? new Response('', { status: 502 })
				: Response.json({ number: 1 }),
	});
	assert.equal((await client.readIssue(1)).number, 1);
	assert.equal(calls, 2);
	for (const status of [403, 503]) {
		const methods: string[] = [];
		const failing = createProjectStatusClient({
			repository: 'morshoto/framekit',
			token: 'fixture',
			sleep: async () => {},
			fetchImpl: async (_, init) => {
				methods.push(init?.method ?? 'GET');
				return new Response('', { status });
			},
		});
		await assert.rejects(
			failing.readIssue(1),
			status === 503
				? /server .*exhausted-or-deferred/
				: /authorization-or-unknown/,
		);
		const reads = Array(status === 503 ? 4 : 1).fill('GET');
		assert.deepEqual(methods, reads);
		methods.length = 0;
		await assert.rejects(
			failing.setIssueStatusLabel({ number: 1, labels: [] }, 'Pending'),
			/PARTIAL_STATUS_SYNC/,
		);
		assert.deepEqual(methods, ['POST', ...reads]);
	}
});

test('project GraphQL queries retry gateway failures without retrying mutations', async () => {
	const operations: string[] = [];
	const client = createProjectStatusClient({
		repository: 'morshoto/framekit',
		token: 'fixture',
		sleep: async () => {},
		fetchImpl: async (_, init) => {
			operations.push(
				JSON.parse(String(init?.body)).query.trim().split(/[\s(]/)[0],
			);
			return new Response('', { status: 504 });
		},
	});
	await assert.rejects(client.getProject(), /server .*exhausted-or-deferred/);
	const reads = Array(4).fill('query');
	assert.deepEqual(operations, reads);
	operations.length = 0;
	await assert.rejects(
		client.setProjectStatus(
			{
				id: 'p',
				statusField: { id: 's', name: 'Status' },
				options: new Map([['Pending', 'o']]),
				items: [],
			},
			'i',
			'Pending',
			'Backlog',
		),
		/PARTIAL_STATUS_SYNC/,
	);
	assert.deepEqual(operations, ['mutation', ...reads]);
});

test('PR source paginates links/checks, uses current heads and test-merge results, and skips closed PRs', async () => {
	const pageInfo = (endCursor: string | null = null) => ({
		hasNextPage: endCursor !== null,
		endCursor,
	});
	const calls: Array<Record<string, unknown>> = [];
	const check = (
		databaseId: number,
		conclusion: string,
		required = true,
	) => ({
		__typename: 'CheckRun',
		name: 'Tests',
		databaseId,
		status: 'COMPLETED',
		conclusion,
		required,
	});
	const fetchImpl: typeof fetch = async (_input, init) => {
		const { query, variables } = JSON.parse(String(init?.body));
		calls.push(variables);
		let data;
		if (query.includes('pullRequests(first:')) {
			data = {
				repository: {
					pullRequests: {
						nodes: [{ number: variables.after ? 21 : 20 }],
						pageInfo: pageInfo(
							variables.after ? null : 'pr-page-2',
						),
					},
				},
			};
		} else if (query.includes('... on StatusCheckRollup')) {
			data = {
				node: {
					contexts: {
						nodes: [check(3, 'SUCCESS')],
						pageInfo: pageInfo(),
					},
				},
			};
		} else if (variables.after === 'link-page-2') {
			data = {
				repository: {
					pullRequest: {
						closingIssuesReferences: {
							nodes: [
								{
									number: 12,
									repository: {
										nameWithOwner: 'morshoto/framekit',
									},
								},
							],
							pageInfo: pageInfo(),
						},
					},
				},
			};
		} else if (variables.number === 21) {
			data = { repository: { pullRequest: { state: 'CLOSED' } } };
		} else {
			assert.match(query, /\bisDraft\b/);
			data = {
				repository: {
					pullRequest: {
						number: 20,
						state: 'OPEN',
						isDraft: false,
						body: 'Refs #8',
						mergeable: 'MERGEABLE',
						mergeStateStatus: 'BLOCKED',
						closingIssuesReferences: {
							nodes: [
								{
									number: 10,
									repository: {
										nameWithOwner: 'morshoto/framekit',
									},
								},
								{
									number: 99,
									repository: { nameWithOwner: 'other/repo' },
								},
							],
							pageInfo: pageInfo('link-page-2'),
						},
						commits: {
							nodes: [
								{
									commit: {
										statusCheckRollup: {
											id: 'head-rollup',
											contexts: {
												nodes: [
													check(1, 'FAILURE'),
													check(2, 'FAILURE', false),
												],
												pageInfo: pageInfo(),
											},
										},
									},
								},
							],
						},
						potentialMergeCommit: {
							statusCheckRollup: {
								id: 'merge-rollup',
								contexts: {
									nodes: [check(2, 'FAILURE')],
									pageInfo: pageInfo('check-page-2'),
								},
							},
						},
					},
				},
			};
		}
		return Response.json({ data });
	};
	const source = createPullRequestStatusSource({
		repository: 'morshoto/framekit',
		token: 'fixture',
		fetchImpl,
	});
	const snapshots = await source.readOpenPullRequests();
	assert.equal(snapshots.length, 1);
	assert.deepEqual(snapshots[0].issueNumbers, [8, 10, 12]);
	assert.equal(snapshots[0].isDraft, false);
	assert.equal(
		choosePullRequestStatus({ ...snapshots[0], isDraft: true }),
		'In progress',
	);
	assert.equal(choosePullRequestStatus(snapshots[0]), 'In review');
	assert.ok(calls.some((variables) => variables.after === 'pr-page-2'));
	assert.ok(calls.some((variables) => variables.after === 'link-page-2'));
	assert.ok(
		calls.some(
			(variables) =>
				variables.id === 'merge-rollup' &&
				variables.after === 'check-page-2',
		),
	);
});

test('PR source fails before status writes if GitHub cannot return complete state', async () => {
	for (const response of [
		Response.json({ errors: [{ message: 'insufficient scopes' }] }),
		new Response('', { status: 503 }),
	]) {
		const source = createPullRequestStatusSource({
			repository: 'morshoto/framekit',
			token: 'fixture',
			fetchImpl: async () => response,
		});
		await assert.rejects(
			source.readOpenPullRequests(),
			/GITHUB_GRAPHQL_REQUEST_FAILED/,
		);
	}
});

test('reconciliation uses current PR state, keeps closed issues Done, and combines related PRs', async () => {
	const updates: string[] = [];
	const project = { id: 'project', statusField: { id: 'status' }, items: [] };
	const client = {
		getProject: async () => project,
		readIssue: async (number: number) =>
			number === 10
				? null
				: {
						number,
						node_id: `issue-${number}`,
						state: number === 9 ? 'closed' : 'open',
						pull_request: number === 12 ? {} : undefined,
						labels: [{ name: 'Status: Pending' }],
					},
		projectItemForIssue: (_project: unknown, nodeId: string) =>
			nodeId === 'issue-11'
				? undefined
				: {
						id: nodeId,
						fieldValues: {
							nodes: [
								{ field: { id: 'status' }, name: 'Pending' },
							],
						},
					},
		setIssueStatusLabel: async (
			issue: { number: number },
			status: string,
		) => {
			updates.push(`label:${issue.number}:${status}`);
		},
		setProjectStatus: async (
			_project: unknown,
			item: string,
			status: string,
		) => {
			updates.push(`board:${item}:${status}`);
			return true;
		},
	} as unknown as Parameters<typeof syncPullRequestStatuses>[0]['client'];
	const pr = {
		number: 20,
		issueNumbers: [8, 9, 10, 11, 12],
		mergeable: 'MERGEABLE',
		mergeStateStatus: 'CLEAN',
		isDraft: false,
		checks: [],
	};
	let pullRequests = [
		pr,
		{ ...pr, number: 21, issueNumbers: [8], mergeStateStatus: 'BEHIND' },
	];
	const source = { readOpenPullRequests: async () => pullRequests };
	await syncPullRequestStatuses({ client, source });
	assert.deepEqual(updates, ['label:8:Pending', 'board:issue-8:Pending']);
	updates.length = 0;
	// A later success rereads the current state rather than replaying the old failure event.
	pullRequests = [pr];
	await syncPullRequestStatuses({ client, source });
	assert.deepEqual(updates, ['label:8:In review', 'board:issue-8:In review']);
});

test('PR workflow fails visibly when the project token is missing', async () => {
	const workflow = await readRepositoryFile(
		'.github/action/sync-project-status/action.yml',
	);
	const guard = workflow.match(
		/- name: Check project token\n[\s\S]*?run: \|\n([\s\S]*?)\n      env:/,
	)?.[1];
	assert.ok(guard, 'project token guard must exist');
	const result = spawnSync('bash', ['-e', '-c', guard], {
		env: {
			...process.env,
			GH_TOKEN_FRAMEKIT_PJ: '',
			SOURCE: 'pull-request',
			GITHUB_OUTPUT: '/dev/null',
		},
		encoding: 'utf8',
	});
	const issue = spawnSync('bash', ['-e', '-c', guard], {
		env: {
			GH_TOKEN_FRAMEKIT_PJ: '',
			SOURCE: 'issue',
			GITHUB_OUTPUT: '/dev/null',
		},
		encoding: 'utf8',
	});
	assert.equal(issue.status, 0);
	assert.match(issue.stdout, /::warning::/);
	assert.notEqual(result.status, 0, 'missing token must fail the workflow');
	assert.match(result.stdout + result.stderr, /GH_TOKEN_FRAMEKIT_PJ/);
});

test('PR workflow supports manual sync without executing PR code', async () => {
	const workflow = await readRepositoryFile(
		'.github/workflows/pj-status.yml',
	);
	assert.match(workflow, /^    workflow_dispatch:$/m);
	assert.match(
		workflow,
		/ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
	);
	assert.match(workflow, /persist-credentials: false/);
	assert.match(workflow, /vars\.ENABLE_PR_PROJECT_SYNC == 'true'/);
	assert.match(
		workflow,
		/project-token: \$\{\{ secrets\.GH_TOKEN_FRAMEKIT_PJ \}\}/,
	);
	assert.doesNotMatch(
		workflow,
		/pull_request\.head|pnpm install|npm install/,
	);
});

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

async function readRepositoryFile(relativePath: string): Promise<string> {
	return readFile(resolve(repository, relativePath), 'utf8');
}

test('project statuses map only the five workflow labels', () => {
	assert.deepEqual(PROJECT_STATUSES, [
		'Backlog',
		'In progress',
		'In review',
		'Pending',
		'Done',
	]);
	assert.equal(statusFromLabel('Status: In review'), 'In review');
	assert.equal(statusFromLabel('Problem: Bug'), null);
});

test('issue lifecycle assigns the documented default status', () => {
	assert.equal(
		chooseIssueStatus({ action: 'opened', labels: ['Status: In review'] }),
		'Backlog',
	);
	assert.equal(
		chooseIssueStatus({ action: 'reopened', labels: ['Status: Done'] }),
		'Backlog',
	);
	assert.equal(
		chooseIssueStatus({
			action: 'closed',
			labels: ['Status: In progress'],
		}),
		'Done',
	);
});

test('delayed PR label events cannot move an already closed issue out of Done', async () => {
	const statuses: string[] = [];
	const client = {
		getProject: async () => ({
			id: 'project',
			statusField: { id: 'status' },
		}),
		projectItemForIssue: () => ({ id: 'item', fieldValues: { nodes: [] } }),
		readIssue: async () => ({
			number: 8,
			node_id: 'issue-8',
			state: 'closed',
			labels: [{ name: 'Status: In progress' }],
		}),
		setIssueStatusLabel: async (_issue: unknown, status: string) => {
			statuses.push(status);
		},
		setProjectStatus: async (
			_project: unknown,
			_item: unknown,
			status: string,
		) => {
			statuses.push(status);
			return true;
		},
	} as unknown as Parameters<typeof syncIssueEvent>[0]['client'];
	await syncIssueEvent({
		client,
		issue: { number: 8, node_id: 'issue-8', state: 'open' },
		action: 'labeled',
		eventLabel: 'Status: In progress',
	});
	assert.deepEqual(statuses, ['Done', 'Done']);
});

test('opened pull request events do not add pull request cards to the project', async () => {
	let addCalls = 0;
	const project = {
		id: 'project-3',
		statusField: { id: 'status-field' },
		options: new Map(),
		items: [],
	};
	const client = {
		getProject: async () => project,
		projectItemForIssue: () => undefined,
		addIssueToProject: async () => {
			addCalls += 1;
			return 'item-pr-8';
		},
	};

	const result = await syncIssueEvent({
		client: client as unknown as Parameters<
			typeof syncIssueEvent
		>[0]['client'],
		issue: {
			node_id: 'pull-request-node-8',
			number: 8,
			state: 'open',
			pull_request: {},
		},
		action: 'opened',
	});

	assert.deepEqual(result, {
		action: 'skipped',
		reason: 'issue-not-in-project',
	});
	assert.equal(addCalls, 0);
});

test('status label events use the newly added label while it remains on the issue', () => {
	assert.equal(
		chooseIssueStatus({
			action: 'labeled',
			eventLabel: 'Status: In review',
			labels: ['Status: In review'],
		}),
		'In review',
	);
	assert.equal(
		chooseIssueStatus({
			action: 'labeled',
			eventLabel: 'Status: In review',
			labels: ['Status: Pending'],
		}),
		'Pending',
	);
	assert.equal(
		chooseIssueStatus({ action: 'unlabeled', labels: [] }),
		'Backlog',
	);
	assert.equal(
		chooseIssueStatus({
			action: 'labeled',
			eventLabel: 'Status: Done',
			labels: ['Status: Done', 'Status: Pending'],
		}),
		'Done',
	);
	assert.throws(
		() =>
			chooseIssueStatus({
				action: 'unlabeled',
				labels: ['Status: Done', 'Status: Pending'],
			}),
		/MULTIPLE_STATUS_LABELS/,
	);
});

test('backfill follows one existing label and seeds missing labels from the board', () => {
	assert.deepEqual(
		backfillStatus({
			labels: ['Status: Pending'],
			boardStatus: 'In progress',
		}),
		{
			conflict: false,
			status: 'Pending',
			seedLabel: false,
		},
	);
	assert.deepEqual(backfillStatus({ labels: [], boardStatus: 'In review' }), {
		conflict: false,
		status: 'In review',
		seedLabel: true,
	});
	assert.deepEqual(backfillStatus({ labels: [], boardStatus: null }), {
		conflict: false,
		status: 'Backlog',
		seedLabel: true,
	});
	assert.deepEqual(
		backfillStatus({
			labels: ['Status: Pending', 'Status: Done'],
			boardStatus: 'Done',
		}),
		{
			conflict: true,
			labels: ['Status: Pending', 'Status: Done'],
		},
	);
});

test('status label changes preserve unrelated labels and leave exactly one status', () => {
	assert.deepEqual(
		statusLabelChanges(['Problem: Bug', 'Status: Backlog'], 'In progress'),
		{
			add: ['Status: In progress'],
			remove: ['Status: Backlog'],
		},
	);
	assert.deepEqual(
		statusLabelChanges(
			['Problem: Bug', 'Status: In progress'],
			'In progress',
		),
		{
			add: [],
			remove: [],
		},
	);
});

test('label event removes the previous status label and updates the project field', async () => {
	const calls: Array<{
		method: string;
		pathname: string;
		body?: Record<string, unknown>;
	}> = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		const body = init?.body
			? (JSON.parse(String(init.body)) as Record<string, unknown>)
			: undefined;
		calls.push({ method, pathname: url.pathname, body });

		if (url.pathname === '/graphql') {
			const query = String(body?.query);
			if (query.includes('updateProjectV2ItemFieldValue')) {
				return new Response(
					JSON.stringify({
						data: {
							updateProjectV2ItemFieldValue: {
								projectV2Item: { id: 'item-8' },
							},
						},
					}),
				);
			}
			return new Response(
				JSON.stringify({
					data: {
						user: {
							projectV2: {
								id: 'project-3',
								fields: {
									nodes: [
										{
											id: 'status-field',
											name: 'Status',
											options: PROJECT_STATUSES.map(
												(name) => ({
													id: `option-${name}`,
													name,
												}),
											),
										},
									],
								},
								items: {
									nodes: [
										{
											id: 'item-8',
											fieldValues: {
												nodes: [
													{
														field: {
															id: 'status-field',
															name: 'Status',
														},
														name: 'Backlog',
													},
												],
											},
											content: { id: 'issue-node-8' },
										},
									],
									pageInfo: {
										hasNextPage: false,
										endCursor: null,
									},
								},
							},
						},
					},
				}),
			);
		}
		if (url.pathname.endsWith('/issues/8')) {
			return new Response(
				JSON.stringify({
					number: 8,
					node_id: 'issue-node-8',
					labels: [
						{ name: 'Problem: Bug' },
						{ name: 'Status: Backlog' },
						{ name: 'Status: In progress' },
					],
				}),
			);
		}
		if (method === 'DELETE') return new Response(null, { status: 204 });
		throw new Error(`Unexpected request: ${method} ${url.pathname}`);
	};
	const client = createProjectStatusClient({
		repository: 'morshoto/framekit',
		token: 'fixture-token',
		fetchImpl,
	});

	const result = await syncIssueEvent({
		client,
		issue: { node_id: 'issue-node-8', number: 8, state: 'open' },
		action: 'labeled',
		eventLabel: 'Status: In progress',
	});

	assert.deepEqual(result, { action: 'updated', status: 'In progress' });
	assert.ok(
		calls.some(
			(call) =>
				call.method === 'DELETE' &&
				call.pathname.endsWith('/labels/Status%3A%20Backlog'),
		),
	);
	const update = calls.find((call) =>
		String(call.body?.query).includes('updateProjectV2ItemFieldValue'),
	);
	assert.deepEqual(update?.body?.variables, {
		project: 'project-3',
		item: 'item-8',
		field: 'status-field',
		option: 'option-In progress',
	});
});

test('backfill seeds matching project issues without importing PRs or other repositories', async () => {
	const project = {
		id: 'project-3',
		statusField: { id: 'status-field', name: 'Status' },
		options: new Map(
			PROJECT_STATUSES.map((status) => [status, `option-${status}`]),
		),
		items: [
			{
				id: 'item-8',
				fieldValues: {
					nodes: [
						{ field: { id: 'status-field' }, name: 'In progress' },
					],
				},
				content: {
					__typename: 'Issue',
					number: 8,
					repository: { nameWithOwner: 'morshoto/framekit' },
					labels: { nodes: [] },
				},
			},
			{
				id: 'item-9',
				fieldValues: { nodes: [] },
				content: {
					__typename: 'PullRequest',
					number: 9,
					repository: { nameWithOwner: 'morshoto/framekit' },
				},
			},
			{
				id: 'item-10',
				fieldValues: { nodes: [] },
				content: {
					__typename: 'Issue',
					number: 10,
					repository: { nameWithOwner: 'other/repo' },
					labels: { nodes: [] },
				},
			},
		],
	};
	const changes: string[] = [];
	const client = {
		getProject: async () => project,
		readIssue: async (number: number) => ({
			number,
			node_id: `issue-node-${number}`,
			labels: [],
		}),
		setIssueStatusLabel: async (
			_issue: { number: number },
			status: string,
		) => {
			changes.push(`label:${status}`);
		},
		setProjectStatus: async (
			_project: unknown,
			_item: string,
			status: string,
			previous: string | null,
		) => {
			changes.push(`board:${previous}->${status}`);
			return previous !== status;
		},
	} as unknown as Parameters<typeof backfillProject>[0]['client'];
	const log = { log: () => {}, error: () => {} };

	const result = await backfillProject({
		client,
		repository: 'morshoto/framekit',
		log,
	});

	assert.deepEqual(result, { scanned: 1, updated: 1, conflicts: 0 });
	assert.deepEqual(changes, [
		'label:In progress',
		'board:In progress->In progress',
	]);
});

test('workflow uses the dedicated project token and supports event sync plus backfill', async () => {
	const workflow = await readRepositoryFile(
		'.github/workflows/pj-status.yml',
	);
	assert.match(workflow, /^\s*issues:\s*$/m);
	assert.match(workflow, /^\s*workflow_dispatch:\s*$/m);
	assert.match(
		workflow,
		/types:\s*\[\s*opened,\s*reopened,\s*closed,\s*labeled,\s*unlabeled,\s*milestoned,\s*demilestoned,?\s*\]/,
	);
	assert.match(workflow, /sync-project-status:/);
	assert.match(
		workflow,
		/github\.event_name == 'workflow_dispatch' [\s\S]*?github\.event_name == 'issues'/,
	);
	assert.match(workflow, /inputs\.source == 'issue'/);
	assert.match(
		workflow,
		/project-token:\s*\$\{\{\s*secrets\.GH_TOKEN_FRAMEKIT_PJ\s*\}\}/,
	);
	assert.match(workflow, /cancel-in-progress:\s+false/);
});
