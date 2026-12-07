import { createGitHubRequestPolicy, isReadOnlyGraphQL } from './github-request-policy.mjs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectStatusClient } from './sync-project-status.mjs';

const FAILED_CHECKS = new Set(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);

export function choosePullRequestStatus({ mergeable, mergeStateStatus, isDraft, checks }) {
	if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY' || mergeStateStatus === 'BEHIND'
		|| checks.some((check) => check.required && (
			(check.status === 'COMPLETED' && FAILED_CHECKS.has(check.conclusion))
			|| check.state === 'FAILURE' || check.state === 'ERROR'
		))) return 'Pending';
	return isDraft ? 'In progress' : 'In review';
}

export function extractLinkedIssueNumbers(body, repository) {
	if (typeof body !== 'string' || !body) return [];
	const numbers = new Set();
	const escaped = repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const references = new RegExp(`(?:^|[\\s([,:;])#([1-9]\\d*)\\b|(?:^|[\\s([,:;])${escaped}#([1-9]\\d*)\\b|https://github\\.com/${escaped}/issues/([1-9]\\d*)\\b`, 'g');
	for (const match of body.matchAll(references)) {
		const number = Number(match[1] ?? match[2] ?? match[3]);
		if (Number.isSafeInteger(number)) numbers.add(number);
	}
	return [...numbers];
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const DIRECT_PR_EVENTS = new Set([
	'pull_request_target',
	'pull_request',
	'pull_request_review',
	'pull_request_review_comment',
]);

export function classifyPullRequestEvent({ eventName, event, repository }) {
	if (!eventName || !event || typeof event !== 'object') {
		return { mode: 'full', reason: 'missing-event' };
	}
	if (eventName === 'push') return { mode: 'full', reason: 'base-branch-push' };
	if (eventName === 'schedule') return { mode: 'full', reason: 'scheduled-repair' };
	if (eventName === 'workflow_dispatch') return { mode: 'full', reason: 'manual-dispatch' };

	if (DIRECT_PR_EVENTS.has(eventName)) {
		const prNumber = event.pull_request?.number;
		if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
			return { mode: 'full', reason: 'missing-pr-number' };
		}
		const action = typeof event.action === 'string' && event.action ? event.action : 'event';
		const isLifecycleEvent = eventName === 'pull_request_target' || eventName === 'pull_request';
		const hints = new Set();
		if (isLifecycleEvent && action === 'edited' && typeof event.changes?.body?.from === 'string') {
			for (const number of extractLinkedIssueNumbers(event.changes.body.from, repository)) hints.add(number);
		}
		if (isLifecycleEvent && action === 'closed' && typeof event.pull_request?.body === 'string') {
			for (const number of extractLinkedIssueNumbers(event.pull_request.body, repository)) hints.add(number);
		}
		return {
			mode: 'targeted',
			reason: `${eventName}:${action}`,
			pullRequestNumbers: [prNumber],
			commitSha: null,
			hintIssueNumbers: [...hints],
			includeClosedTargetLinks: isLifecycleEvent && (action === 'closed' || action === 'edited'),
		};
	}

	if (eventName === 'workflow_run') {
		const run = event.workflow_run;
		if (!run || typeof run !== 'object') return { mode: 'full', reason: 'missing-workflow-run' };
		const prNumbers = Array.isArray(run.pull_requests)
			? [...new Set(run.pull_requests.map((pr) => pr?.number).filter((n) => Number.isSafeInteger(n) && n > 0))]
			: [];
		const commitSha = typeof run.head_sha === 'string' && COMMIT_SHA_PATTERN.test(run.head_sha) ? run.head_sha : null;
		if (prNumbers.length > 0) {
			return {
				mode: 'targeted',
				reason: 'workflow_run:pull_requests',
				pullRequestNumbers: prNumbers,
				commitSha,
				hintIssueNumbers: [],
				includeClosedTargetLinks: false,
			};
		}
		if (commitSha) {
			return {
				mode: 'targeted',
				reason: 'workflow_run:head_sha',
				pullRequestNumbers: [],
				commitSha,
				hintIssueNumbers: [],
				includeClosedTargetLinks: false,
			};
		}
		return { mode: 'full', reason: 'ambiguous-workflow-run' };
	}

	if (eventName === 'status') {
		const commitSha = typeof event.sha === 'string' && COMMIT_SHA_PATTERN.test(event.sha) ? event.sha : null;
		if (!commitSha) return { mode: 'full', reason: 'missing-status-sha' };
		return {
			mode: 'targeted',
			reason: 'status:sha',
			pullRequestNumbers: [],
			commitSha,
			hintIssueNumbers: [],
			includeClosedTargetLinks: false,
		};
	}

	return { mode: 'full', reason: 'ambiguous-event' };
}

export function evaluateRunContinuity({ runs, currentRunId, currentRunNumber, currentRunAttempt = 1 }) {
	if (!Number.isSafeInteger(currentRunNumber) || currentRunNumber <= 1) {
		return { safeForTargeted: false, reason: 'initial-or-unknown-run' };
	}
	if (Number.isSafeInteger(currentRunAttempt) && currentRunAttempt > 1) {
		return { safeForTargeted: false, reason: 'rerun-attempt' };
	}
	if (!Array.isArray(runs) || runs.length === 0) {
		return { safeForTargeted: false, reason: 'missing-run-history' };
	}
	const earlierRuns = runs.filter(
		(run) => run && run.id !== currentRunId && Number.isSafeInteger(run.run_number) && run.run_number < currentRunNumber,
	);
	if (earlierRuns.some((run) => run.status !== 'completed')) {
		return { safeForTargeted: false, reason: 'earlier-run-active' };
	}
	const previous = earlierRuns.find((run) => run.run_number === currentRunNumber - 1);
	if (!previous) {
		return { safeForTargeted: false, reason: 'predecessor-missing' };
	}
	if (previous.conclusion !== 'success') {
		return { safeForTargeted: false, reason: `predecessor-${previous.conclusion ?? 'incomplete'}` };
	}
	return { safeForTargeted: true, reason: 'predecessor-succeeded', predecessorRunNumber: previous.run_number };
}

export function createWorkflowRunGuard({
	repository,
	token,
	runId,
	runNumber,
	runAttempt = 1,
	workflowFile = 'project-pr-status.yml',
	apiUrl = 'https://api.github.com',
	fetchImpl = fetch,
	log = console.log,
}) {
	const request = createGitHubRequestPolicy({ fetchImpl, log });
	const apiRoot = apiUrl.replace(/\/$/, '');
	return {
		async checkContinuity() {
			if (!Number.isSafeInteger(runNumber) || runNumber <= 1) {
				return { safeForTargeted: false, reason: 'initial-or-unknown-run' };
			}
			if (Number.isSafeInteger(runAttempt) && runAttempt > 1) {
				return { safeForTargeted: false, reason: 'rerun-attempt' };
			}
			if (!repository || !/^[^/]+\/[^/]+$/.test(repository) || !token) {
				return { safeForTargeted: false, reason: 'missing-actions-token' };
			}
			try {
				const data = await request(
					`${apiRoot}/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=20`,
					{
						method: 'GET',
						headers: {
							Accept: 'application/vnd.github+json',
							Authorization: `Bearer ${token}`,
							'X-GitHub-Api-Version': '2022-11-28',
						},
					},
					{ readOnly: true },
				);
				return evaluateRunContinuity({
					runs: data?.workflow_runs,
					currentRunId: runId,
					currentRunNumber: runNumber,
					currentRunAttempt: runAttempt,
				});
			} catch {
				return { safeForTargeted: false, reason: 'run-history-unavailable' };
			}
		},
	};
}

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const CONTEXTS = `contexts(first:100, after:$after) {
	nodes {
		__typename
		... on CheckRun { name databaseId status conclusion required:isRequired(pullRequestNumber:$number) }
		... on StatusContext { name:context createdAt state required:isRequired(pullRequestNumber:$number) }
	}
	${PAGE_INFO}
}`;
const ROLLUP = `statusCheckRollup { id ${CONTEXTS} }`;
const PULL_REQUEST_FIELDS = `
 number body state isDraft mergeable mergeStateStatus
 closingIssuesReferences(first:100) { nodes { number repository { nameWithOwner } } ${PAGE_INFO} }
 commits(last:1) { nodes { commit { ${ROLLUP} } } }
 potentialMergeCommit { ${ROLLUP} }
`;
const PULL_REQUEST_QUERY = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
 repository(owner:$owner, name:$name) {
  pullRequest(number:$number) { ${PULL_REQUEST_FIELDS} }
 }
}`;
const PR_BATCH_SIZE = 5;


// A rerun may coexist with an older failed run in the rollup. Keep its latest
// required context; optional contexts with the same name cannot replace it.
function latestRequiredContexts(contexts) {
	const latest = new Map();
	for (const context of contexts.filter((entry) => entry.required)) {
		const key = `${context.__typename}:${context.name}`;
		const previous = latest.get(key);
		if (!previous || (context.databaseId ?? context.createdAt) > (previous.databaseId ?? previous.createdAt)) {
			latest.set(key, context);
		}
	}
	return latest;
}

export function createPullRequestStatusSource({ repository, token, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
	if (!/^[^/]+\/[^/]+$/.test(repository)) throw new Error('GITHUB_REPOSITORY_INVALID');
	if (!token) throw new Error('FRAMEKIT_PROJECT_TOKEN_REQUIRED');
	const [owner, name] = repository.split('/');
	const request = createGitHubRequestPolicy({ fetchImpl });
	const graphql = (query, variables) => request(`${apiUrl.replace(/\/$/, '')}/graphql`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ query, variables }),
	}, { graphql: true, readOnly: isReadOnlyGraphQL(query) });

	const readContexts = async (rollup, number) => {
		if (!rollup) return [];
		const contexts = [...rollup.contexts.nodes];
		let page = rollup.contexts.pageInfo;
		while (page.hasNextPage) {
			const data = await graphql(`query($id:ID!, $number:Int!, $after:String) {
				node(id:$id) { ... on StatusCheckRollup { ${CONTEXTS} } }
			}`, { id: rollup.id, number, after: page.endCursor });
			contexts.push(...data.node.contexts.nodes);
			page = data.node.contexts.pageInfo;
		}
		return contexts;
	};
	const readLinkedIssueNumbers = async (pr) => {
		const linked = [...(pr.closingIssuesReferences?.nodes ?? [])];
		let page = pr.closingIssuesReferences?.pageInfo;
		while (page?.hasNextPage) {
			const next = await graphql(`query($owner:String!, $name:String!, $number:Int!, $after:String) {
				repository(owner:$owner,name:$name) { pullRequest(number:$number) {
					closingIssuesReferences(first:100,after:$after) { nodes { number repository { nameWithOwner } } ${PAGE_INFO} }
				} }
			}`, { owner, name, number: pr.number, after: page.endCursor });
			const connection = next.repository.pullRequest.closingIssuesReferences;
			linked.push(...connection.nodes);
			page = connection.pageInfo;
		}
		const issueNumbers = new Set(extractLinkedIssueNumbers(pr.body ?? '', repository));
		for (const issue of linked) {
			if (issue.repository.nameWithOwner === repository) issueNumbers.add(issue.number);
		}
		return [...issueNumbers];
	};
	const hydratePullRequest = async (pr) => {
		// A queued event may run after the PR was closed or merged.
		if (!pr || pr.state !== 'OPEN') return null;
		const number = pr.number;
		const issueNumbers = await readLinkedIssueNumbers(pr);
		const head = await readContexts(pr.commits.nodes[0]?.commit.statusCheckRollup, number);
		const merge = await readContexts(pr.potentialMergeCommit?.statusCheckRollup, number);
		const checks = latestRequiredContexts(head);
		// GitHub uses a test-merge result when that context exists there, and the
		// head result otherwise. Never let a stale head failure beat a merge pass.
		for (const [key, context] of latestRequiredContexts(merge)) checks.set(key, context);
		return {
			number, issueNumbers, mergeable: pr.mergeable,
			mergeStateStatus: pr.mergeStateStatus,
			isDraft: pr.isDraft,
			checks: [...checks.values()],
		};
	};
	const readSnapshotsForNumbers = async (rawNumbers, { minBatchSize = 2 } = {}) => {
		const numbers = [...new Set(rawNumbers.filter((n) => Number.isSafeInteger(n) && n > 0))];
		if (!numbers.length) return [];
		const snapshots = [];
		for (let offset = 0; offset < numbers.length; offset += PR_BATCH_SIZE) {
			const batch = numbers.slice(offset, offset + PR_BATCH_SIZE);
			let items;
			if (numbers.length < minBatchSize) {
				items = [];
				for (const number of batch) {
					const data = await graphql(PULL_REQUEST_QUERY, { owner, name, number, after: null });
					items.push(data.repository.pullRequest);
				}
			} else {
				const params = batch.map((_, i) => `$n${i}:Int!`).join(',');
				const selections = batch.map((_, i) => `pr_${i}: pullRequest(number:$n${i}) { ${PULL_REQUEST_FIELDS.replaceAll('$number', `$n${i}`)} }`).join('\n');
				const variables = { owner, name, after: null, ...Object.fromEntries(batch.map((number, i) => [`n${i}`, number])) };
				const data = await graphql(`query($owner:String!,$name:String!,$after:String,${params}) { repository(owner:$owner,name:$name) { ${selections} } }`, variables);
				if (!data.repository || batch.some((number, i) => !Object.hasOwn(data.repository, `pr_${i}`) || (data.repository[`pr_${i}`] && data.repository[`pr_${i}`].number !== number))) {
					throw new Error('PR_BATCH_INCOMPLETE: pull request batch did not match the requested numbers');
				}
				items = batch.map((_, i) => data.repository[`pr_${i}`]);
			}
			for (const item of items) {
				const snapshot = await hydratePullRequest(item);
				if (snapshot) snapshots.push(snapshot);
			}
		}
		return snapshots;
	};
	return {
		async readOpenPullRequestIndex() {
			const entries = [];
			let after = null;
			do {
				const data = await graphql(`query($owner:String!, $name:String!, $after:String) {
					repository(owner:$owner,name:$name) { pullRequests(first:100,states:OPEN,after:$after) {
						nodes {
							number
							body
							headRefOid
							closingIssuesReferences(first:100) { nodes { number repository { nameWithOwner } } ${PAGE_INFO} }
						}
						${PAGE_INFO}
					} }
				}`, { owner, name, after });
				const connection = data.repository.pullRequests;
				for (const pr of connection.nodes) {
					entries.push({
						number: pr.number,
						headRefOid: pr.headRefOid ?? null,
						issueNumbers: await readLinkedIssueNumbers(pr),
					});
				}
				after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
			} while (after);
			return entries;
		},
		async readPullRequestLinks(number) {
			const data = await graphql(`query($owner:String!, $name:String!, $number:Int!) {
				repository(owner:$owner,name:$name) { pullRequest(number:$number) {
					number
					state
					body
					closingIssuesReferences(first:100) { nodes { number repository { nameWithOwner } } ${PAGE_INFO} }
				} }
			}`, { owner, name, number });
			const pr = data.repository?.pullRequest;
			if (!pr) return null;
			return {
				number: pr.number,
				state: pr.state,
				issueNumbers: await readLinkedIssueNumbers(pr),
			};
		},
		readPullRequestsByNumbers(numbers) {
			return readSnapshotsForNumbers(numbers, { minBatchSize: 2 });
		},
		async readOpenPullRequests() {
			const numbers = [];
			let after = null;
			do {
				const data = await graphql(`query($owner:String!, $name:String!, $after:String) {
					repository(owner:$owner,name:$name) { pullRequests(first:100,states:OPEN,after:$after) {
						nodes { number } ${PAGE_INFO}
					} }
				}`, { owner, name, after });
				const connection = data.repository.pullRequests;
				numbers.push(...connection.nodes.map((pr) => pr.number));
				after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
			} while (after);
			return readSnapshotsForNumbers(numbers, { minBatchSize: PR_BATCH_SIZE });
		},
	};
}

const STATUS_PRIORITIES = { 'In progress': 1, 'In review': 2, Pending: 3 };

function computeIssueStatuses(pullRequests, allowedIssues = null) {
	const statuses = new Map();
	for (const pr of pullRequests) {
		const status = choosePullRequestStatus(pr);
		for (const number of pr.issueNumbers) {
			if (allowedIssues && !allowedIssues.has(number)) continue;
			if (!statuses.has(number) || STATUS_PRIORITIES[status] > STATUS_PRIORITIES[statuses.get(number)]) {
				statuses.set(number, status);
			}
		}
	}
	return statuses;
}

async function applyIssueStatuses({ client, statuses }) {
	if (!statuses.size) return [];
	const results = [];
	if (typeof client.getProjectForIssues === 'function') {
		const active = [];
		for (const [number, status] of statuses) {
			const issue = await client.readIssue(number, { allowNotFound: true });
			// PRs can reference other PRs and completed issues. Neither is an active
			// issue card, and PR activity must never reopen a completed issue.
			if (!issue || issue.pull_request || issue.state !== 'open') continue;
			active.push({ issue, status });
		}
		if (!active.length) return [];
		const project = await client.getProjectForIssues(active.map(({ issue }) => issue.node_id));
		for (const { issue, status } of active) {
			const item = client.projectItemForIssue(project, issue.node_id);
			if (!item) continue;
			await client.setIssueStatusLabel(issue, status);
			const previous = item.fieldValues.nodes.find((value) => value.field?.id === project.statusField.id)?.name ?? null;
			const changed = await client.setProjectStatus(project, item.id, status, previous);
			results.push({ number: issue.number, status, action: changed ? 'updated' : 'unchanged' });
		}
		return results;
	}
	const project = await client.getProject();
	for (const [number, status] of statuses) {
		const issue = await client.readIssue(number, { allowNotFound: true });
		if (!issue || issue.pull_request || issue.state !== 'open') continue;
		const item = client.projectItemForIssue(project, issue.node_id);
		if (!item) continue;
		await client.setIssueStatusLabel(issue, status);
		const previous = item.fieldValues.nodes.find((value) => value.field?.id === project.statusField.id)?.name ?? null;
		const changed = await client.setProjectStatus(project, item.id, status, previous);
		results.push({ number, status, action: changed ? 'updated' : 'unchanged' });
	}
	return results;
}

export async function reconcilePullRequestStatuses({
	client,
	source,
	eventName,
	event,
	repository,
	runGuard,
}) {
	const plan = classifyPullRequestEvent({ eventName, event, repository });
	let mode = plan.mode;
	let reason = plan.reason;

	if (mode === 'targeted') {
		if (!runGuard) {
			mode = 'full';
			reason = 'no-run-guard';
		} else if (typeof source.readOpenPullRequestIndex !== 'function' || typeof source.readPullRequestsByNumbers !== 'function') {
			mode = 'full';
			reason = 'source-full-only';
		} else {
			const continuity = await runGuard.checkContinuity();
			if (!continuity.safeForTargeted) {
				mode = 'full';
				reason = `continuity:${continuity.reason}`;
			}
		}
	}

	if (mode === 'targeted') {
		const openIndex = await source.readOpenPullRequestIndex();
		const seedPrs = new Set(plan.pullRequestNumbers);
		if (!seedPrs.size && plan.commitSha) {
			for (const entry of openIndex) {
				if (entry.headRefOid === plan.commitSha) seedPrs.add(entry.number);
			}
			if (!seedPrs.size) {
				const allOpenNumbers = openIndex.map((entry) => entry.number);
				const pullRequests = await source.readPullRequestsByNumbers(allOpenNumbers);
				const statuses = computeIssueStatuses(pullRequests);
				const results = await applyIssueStatuses({ client, statuses });
				return {
					mode: 'full',
					reason: `unmatched-sha:${plan.reason}`,
					targetPullRequests: pullRequests.map((pr) => pr.number),
					targetIssues: [...statuses.keys()],
					fetchedPullRequests: allOpenNumbers,
					results,
				};
			}
		}

		const affectedIssues = new Set(plan.hintIssueNumbers);
		const indexByNumber = new Map(openIndex.map((entry) => [entry.number, entry]));
		for (const prNumber of seedPrs) {
			const entry = indexByNumber.get(prNumber);
			if (entry) {
				for (const issueNumber of entry.issueNumbers) affectedIssues.add(issueNumber);
			} else if (typeof source.readPullRequestLinks === 'function') {
				const closedLinks = await source.readPullRequestLinks(prNumber);
				for (const issueNumber of closedLinks?.issueNumbers ?? []) affectedIssues.add(issueNumber);
			}
		}

		if (!affectedIssues.size) {
			return {
				mode: 'targeted',
				reason,
				targetPullRequests: [...seedPrs],
				targetIssues: [],
				fetchedPullRequests: [],
				results: [],
			};
		}

		const competingPrNumbers = openIndex
			.filter((entry) => entry.issueNumbers.some((issueNumber) => affectedIssues.has(issueNumber)))
			.map((entry) => entry.number);

		if (!competingPrNumbers.length) {
			return {
				mode: 'targeted',
				reason,
				targetPullRequests: [...seedPrs],
				targetIssues: [...affectedIssues],
				fetchedPullRequests: [],
				results: [],
			};
		}

		const pullRequests = await source.readPullRequestsByNumbers(competingPrNumbers);
		// Only compute statuses for affectedIssues: competing PRs may also reference
		// unrelated neighbor issues whose full set of competing PRs was not fetched.
		const statuses = computeIssueStatuses(pullRequests, affectedIssues);
		const results = await applyIssueStatuses({ client, statuses });
		return {
			mode: 'targeted',
			reason,
			targetPullRequests: [...seedPrs],
			targetIssues: [...affectedIssues],
			fetchedPullRequests: competingPrNumbers,
			results,
		};
	}

	const pullRequests = await source.readOpenPullRequests();
	const statuses = computeIssueStatuses(pullRequests);
	const results = await applyIssueStatuses({ client, statuses });
	return {
		mode: 'full',
		reason,
		targetPullRequests: pullRequests.map((pr) => pr.number),
		targetIssues: [...statuses.keys()],
		fetchedPullRequests: pullRequests.map((pr) => pr.number),
		results,
	};
}

export async function syncPullRequestStatuses(options) {
	const summary = await reconcilePullRequestStatuses(options);
	return summary.results;
}

async function readEventPayload(eventPath) {
	if (!eventPath) return null;
	try {
		return JSON.parse(await readFile(eventPath, 'utf8'));
	} catch {
		return null;
	}
}

function parsePositiveInt(value) {
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function main() {
	const options = {
		repository: process.env.GITHUB_REPOSITORY,
		token: process.env.FRAMEKIT_PROJECT_TOKEN,
		apiUrl: process.env.GITHUB_API_URL,
	};
	const event = await readEventPayload(process.env.GITHUB_EVENT_PATH);
	const runGuard = createWorkflowRunGuard({
		repository: options.repository,
		token: process.env.GITHUB_ACTIONS_TOKEN || options.token,
		runId: parsePositiveInt(process.env.GITHUB_RUN_ID),
		runNumber: parsePositiveInt(process.env.GITHUB_RUN_NUMBER),
		runAttempt: parsePositiveInt(process.env.GITHUB_RUN_ATTEMPT) ?? 1,
		apiUrl: options.apiUrl,
	});
	const summary = await reconcilePullRequestStatuses({
		client: createProjectStatusClient({
			...options,
			projectOwner: process.env.FRAMEKIT_PROJECT_OWNER ?? 'morshoto',
			projectNumber: Number(process.env.FRAMEKIT_PROJECT_NUMBER ?? 3),
		}),
		source: createPullRequestStatusSource(options),
		eventName: process.env.GITHUB_EVENT_NAME,
		event,
		repository: options.repository,
		runGuard,
	});
	console.log(`PR project status sync (${summary.mode}, reason=${summary.reason}, fetched_prs=${summary.fetchedPullRequests.length}, target_issues=${summary.targetIssues.length}): ${JSON.stringify(summary.results)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
