import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const readWorkflow = (name) => load(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));

test('repository label definitions reconcile on configuration changes and repair, not ordinary events', () => {
 const assign = readWorkflow('assign');
 const maintenance = assign;

 assert.equal(assign.jobs['assign-label'].needs, undefined);
 assert.deepEqual(maintenance.on.push.branches, ['main']);
 assert.deepEqual(maintenance.on.push.paths, ['.github/labels/labels.json']);
 assert.ok(Object.hasOwn(maintenance.on, 'workflow_dispatch'));
 assert.deepEqual(maintenance.on.schedule.map(entry => entry.cron).sort(), ['17 * * * *', '31 */6 * * *']);
 const job = maintenance.jobs['sync-labels'];
 assert.equal(job.concurrency.group, 'repository-labels');
 assert.equal(job.permissions.issues, 'write');
 assert.equal(job.permissions.contents, 'read');
 assert.ok(job.steps.some((step) => step.run?.includes('github-label-setup')));
 assert.ok(job.steps.find((step) => step.run?.includes('github-label-setup')).run.includes('--allow-added-labels'));
 assert.ok(job.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'] === false);
});

test('issue project sync starts only for lifecycle or status-label events and manual repair', () => {
 const condition = readWorkflow('pj-status').jobs['sync-project-status'].if;
 for (const action of ['opened', 'reopened', 'closed', 'milestoned', 'demilestoned', 'labeled', 'unlabeled']) assert.ok(condition.includes(`"${action}"`), action);
 for (const label of ['Status: Backlog', 'Status: In progress', 'Status: In review', 'Status: Pending', 'Status: Done']) assert.ok(condition.includes(label), label);
 assert.ok(condition.includes('github.event.label.name'));
 assert.ok(condition.includes("github.event_name == 'workflow_dispatch'"));
});

test('write-capable PR jobs run checked-out code and configuration from the default branch', () => {
 const assign = readWorkflow('assign');
 for (const name of ['assign-label']) {
  const checkout = assign.jobs[name].steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, '${{ github.event.repository.default_branch }}', name);
  assert.equal(checkout.with['persist-credentials'], false, name);
 }
});

test('author assignment runs only for events supported by the pinned action', () => {
 const condition = readWorkflow('assign').jobs['assign-author'].if;
 assert.match(condition, /github\.event\.action == 'opened'/);
 assert.match(condition, /github\.event\.action == 'reopened'/);
 assert.ok(condition.includes("github.event_name == 'pull_request'"));
 assert.ok(condition.includes("github.event_name == 'issues'"));
 for (const bot of ['renovate[bot]', 'dependabot[bot]']) assert.ok(condition.includes(bot));
 assert.equal(condition.includes('synchronize'), false);
 assert.equal(condition.includes('edited'), false);
});

test('workflow conditions preserve behavior across issue and PR event fixtures', async () => {
 const { Parser, Lexer, Evaluator, data } = await import('@actions/expressions');
 const workflow = readWorkflow('assign');
 const condition = (job, eventName, action, label = '', actor = 'contributor', sourceName = 'issue', enabled = '') => {
  const jobs = job === 'sync-project-status' || job === 'sync' ? readWorkflow('pj-status').jobs : workflow.jobs;
  const source = jobs[job].if.replace(/^\s*\$\{\{|\}\}\s*$/g, '').trim();
  const tokens = new Lexer(source).lex().tokens;
  const expr = new Parser(tokens, ['github', 'inputs', 'vars'], []).parse();
  const object = (entries) => new data.Dictionary(...Object.entries(entries).map(([key, value]) => ({ key, value: typeof value === 'string' ? new data.StringData(value) : object(value) })));
  const context = object({ inputs: { source: sourceName, task: sourceName }, vars: { ENABLE_PR_PROJECT_SYNC: enabled }, github: { event_name: eventName, actor, event: { schedule: action, action, label: { name: label } } } });
  return new Evaluator(expr, context).evaluate().coerceString() === 'true';
 };
 for (const [event, value, labels, warn] of [
  ['schedule', '17 * * * *', false, true], ['schedule', '31 */6 * * *', true, false],
  ['push', '', true, false], ['pull_request', 'opened', false, false], ['issues', 'opened', false, true],
 ]) {
  assert.equal(condition('sync-labels', event, value), labels);
  assert.equal(condition('warn-future-blockers', event, value), warn);
 }
 const manual = (job, source, enabled) => condition(job, 'workflow_dispatch', '', '', 'owner', source, enabled);
 assert.equal(manual('sync-labels', 'labels'), true);
 assert.equal(manual('warn-future-blockers', 'labels'), false);
 assert.equal(manual('warn-future-blockers', 'blockers'), true);
 assert.equal(manual('sync-labels', 'blockers'), false);
 assert.equal(manual('sync', 'pull-request'), false);
 assert.equal(manual('sync', 'pull-request', 'true'), true);
 assert.equal(manual('sync', 'issue', 'true'), false);
 assert.equal(manual('sync-project-status', 'pull-request'), false);
 for (const action of ['opened', 'reopened', 'closed', 'milestoned', 'demilestoned']) assert.equal(condition('sync-project-status', 'issues', action), true, action);
 for (const action of ['labeled', 'unlabeled']) {
  for (const label of ['Status: Backlog', 'Status: In progress', 'Status: In review', 'Status: Pending', 'Status: Done']) assert.equal(condition('sync-project-status', 'issues', action, label), true, `${action} ${label}`);
  assert.equal(condition('sync-project-status', 'issues', action, 'Priority: High'), false);
 }
 assert.equal(condition('sync-project-status', 'workflow_dispatch', ''), true);
 assert.equal(condition('sync-project-status', 'pull_request', 'opened'), false);
 for (const action of ['opened', 'reopened']) assert.equal(condition('assign-author', 'pull_request', action), true);
 for (const action of ['synchronize', 'edited']) assert.equal(condition('assign-author', 'pull_request', action), false);
 assert.equal(condition('assign-author', 'pull_request', 'opened', '', 'dependabot[bot]'), false);
 assert.equal(condition('assign-author', 'pull_request', 'opened', '', 'renovate[bot]'), false);
 assert.equal(condition('assign-author', 'issues', 'opened'), true);
 assert.equal(condition('assign-author', 'issues', 'reopened'), false);
});

test('PR events do not assign issue milestones to pull requests', () => {
 const workflow = readWorkflow('assign');
 assert.equal(workflow.jobs['sync-pull-request-milestone'], undefined);
 assert.equal(workflow.on.workflow_dispatch?.inputs?.pr_number, undefined);
});
