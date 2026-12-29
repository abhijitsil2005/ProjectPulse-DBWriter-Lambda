const { linkJiraWorkItem, findKey } = require('../src/workItemLinker');
const { fakeClient } = require('./helpers');

const repo = { id: 'repo-1', projectId: 'p1', jiraProjectKeys: ['PAY'], jiraKeyPattern: null };
const pr = { title: 'PAY-12 fix totals', headRef: 'feature/x', body: '' };

function client({ existing = null } = {}) {
  return fakeClient((sql) => {
    if (sql.startsWith('SELECT id FROM work_items')) return { rows: existing ? [{ id: existing }] : [] };
    if (sql.startsWith('INSERT INTO work_items')) return { rows: [{ id: 'wi-new' }] };
    if (sql.startsWith('UPDATE prs SET linked_work_item_id')) return { rows: [{ id: 'pr-1' }] };
    return { rows: [] };
  });
}

test('links to the existing work item for the key, under a lock', async () => {
  const c = client({ existing: 'wi-1' });
  expect(await linkJiraWorkItem(c, { repo, pr, prIds: ['pr-1'] })).toEqual({ workItemId: 'wi-1', key: 'PAY-12', linked: 1 });
  expect(c.calls[0].sql).toMatch(/pg_advisory_xact_lock/);
  expect(c.calls[0].values).toEqual(['wi:p1:PAY-12']);
  expect(c.calls.some(x => x.sql.startsWith('INSERT INTO work_items'))).toBe(false);
  const link = c.calls.find(x => x.sql.startsWith('UPDATE prs'));
  expect(link.sql).toMatch(/linked_work_item_id IS NULL/);
  expect(link.values).toEqual(['wi-1', ['pr-1']]);
});

test('creates a placeholder Task named after the PR when the key is new', async () => {
  const c = client();
  const out = await linkJiraWorkItem(c, { repo, pr, prIds: ['pr-1'] });
  expect(out.workItemId).toBe('wi-new');
  const ins = c.calls.find(x => x.sql.startsWith('INSERT INTO work_items'));
  expect(ins.sql).toMatch(/'Task'.*'sync'/);
  expect(ins.values).toEqual(['p1', 'PAY-12', 'PAY-12 fix totals']);
});

test('does nothing for a repo without Jira project keys', async () => {
  const c = client();
  expect(await linkJiraWorkItem(c, { repo: { ...repo, jiraProjectKeys: [] }, pr, prIds: ['pr-1'] })).toBeNull();
  expect(c.calls).toEqual([]);
});

test('does nothing when no allowed key is named', async () => {
  const c = client();
  expect(await linkJiraWorkItem(c, { repo, pr: { title: 'Bump UTF-8 lib', headRef: 'deps', body: '' }, prIds: ['pr-1'] })).toBeNull();
  expect(c.calls).toEqual([]);
});

test('an invalid custom pattern skips the link instead of failing the message', () => {
  expect(findKey({ ...repo, jiraKeyPattern: '([' }, pr)).toBeNull();
});
