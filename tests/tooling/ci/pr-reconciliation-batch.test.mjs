import assert from 'node:assert/strict';
import test from 'node:test';
import { createPullRequestStatusSource } from '../../../scripts/sync-pr-project-status.mjs';

test('full reconciliation reads all PR snapshots with bounded GraphQL batches', async () => {
 const calls = [];
 const pageInfo = { hasNextPage: false, endCursor: null };
 const fixture = (number) => ({
  number, body: `Refs #${number + 100}`, state: 'OPEN', isDraft: number % 2 === 0,
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  closingIssuesReferences: { nodes: [], pageInfo }, commits: { nodes: [] }, potentialMergeCommit: null,
 });
 const source = createPullRequestStatusSource({ repository: 'acme/framekit', token: 'fixture', fetchImpl: async (_url, init) => {
  const { query, variables } = JSON.parse(init.body);
  calls.push({ query, variables });
  if (query.includes('pullRequests(first:')) return Response.json({ data: { repository: { pullRequests: { nodes: Array.from({ length: 8 }, (_, i) => ({ number: i + 1 })), pageInfo } } } });
  if (Number.isInteger(variables.number)) return Response.json({ data: { repository: { pullRequest: fixture(variables.number) } } });
  const repository = {};
  for (const [, alias, key] of query.matchAll(/(pr_\d+):\s*pullRequest\(number:\s*\$(n\d+)\)/g)) repository[alias] = fixture(variables[key]);
  return Response.json({ data: { repository } });
 } });
 const snapshots = await source.readOpenPullRequests();
 assert.deepEqual(snapshots.map((snapshot) => snapshot.issueNumbers[0]), [101, 102, 103, 104, 105, 106, 107, 108]);
 assert.deepEqual(snapshots.map((snapshot) => snapshot.isDraft), [false, true, false, true, false, true, false, true]);
 assert.ok(calls.length <= 3, `expected at most 3 GraphQL requests, got ${calls.length}`);
});

test('an incomplete GraphQL batch fails rather than dropping PRs', async () => {
 const source = createPullRequestStatusSource({ repository: 'acme/framekit', token: 'fixture', fetchImpl: async (_url, init) => {
  const { query } = JSON.parse(init.body);
  if (query.includes('pullRequests(first:')) return Response.json({ data: { repository: { pullRequests: { nodes: [1, 2, 3, 4, 5].map((number) => ({ number })), pageInfo: { hasNextPage: false } } } } });
  return Response.json({ data: { repository: {} } });
 } });
 await assert.rejects(source.readOpenPullRequests(), /PR_BATCH_INCOMPLETE/);
});

test('batched snapshots retain paginated links and required checks', async () => {
 const done = { hasNextPage: false, endCursor: null };
 const more = { hasNextPage: true, endCursor: 'next' };
 const seen = [];
 const source = createPullRequestStatusSource({ repository: 'acme/framekit', token: 'fixture', fetchImpl: async (_url, init) => {
  const { query, variables } = JSON.parse(init.body);
  seen.push({ query, variables });
  if (query.includes('pullRequests(first:')) return Response.json({ data: { repository: { pullRequests: { nodes: [1, 2, 3, 4, 5].map((number) => ({ number })), pageInfo: done } } } });
  if (query.includes('node(id:$id)')) return Response.json({ data: { node: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'ci', databaseId: 2, status: 'COMPLETED', conclusion: 'FAILURE', required: true }], pageInfo: done } } } });
  if (query.includes('closingIssuesReferences(first:100,after:$after)')) return Response.json({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: 42, repository: { nameWithOwner: 'acme/framekit' } }], pageInfo: done } } } } });
  const repository = {};
  for (const [, alias, key] of query.matchAll(/(pr_\d+):\s*pullRequest\(number:\s*\$(n\d+)\)/g)) {
   const number = variables[key];
   repository[alias] = { number, body: '', state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', closingIssuesReferences: { nodes: [], pageInfo: number === 1 ? more : done }, commits: { nodes: number === 1 ? [{ commit: { statusCheckRollup: { id: 'rollup', contexts: { nodes: [], pageInfo: more } } } }] : [] }, potentialMergeCommit: null };
  }
  return Response.json({ data: { repository } });
 } });
 const snapshots = await source.readOpenPullRequests();
 assert.deepEqual(snapshots[0].issueNumbers, [42]);
 assert.equal(snapshots[0].checks[0].conclusion, 'FAILURE');
 assert.equal(seen.length, 4);
});
