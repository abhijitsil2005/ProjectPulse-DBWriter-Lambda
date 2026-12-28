const { writePullRequest, statusCandidate } = require('../src/prWriter');
const { parseMessage } = require('../src/contract');
const { fakeClient, prMessage } = require('./helpers');

const repo = { id: 'repo-1', projectId: 'p1', moduleId: 'm1', fullName: 'acme-org/web' };

function client({ existing = [], repoCount = 1, stale = false, status = 'Open', connectionError = null } = {}) {
  return fakeClient((sql) => {
    if (sql.startsWith('SELECT name FROM pr_statuses')) return { rows: status ? [{ name: status }] : [] };
    if (sql.startsWith('SELECT id FROM github_connections')) {
      if (connectionError) throw Object.assign(new Error('x'), { code: connectionError });
      return { rows: [{ id: 'conn-1' }] };
    }
    if (sql.startsWith('SELECT count(*)::int AS n FROM repos')) return { rows: [{ n: repoCount }] };
    if (sql.startsWith('SELECT id, github_updated_at FROM prs')) return { rows: existing };
    if (sql.startsWith('UPDATE prs SET')) return stale ? { rows: [] } : { rows: [{ id: existing[0]?.id || 'pr-1' }] };
    if (sql.startsWith('INSERT INTO prs')) return { rows: [{ id: 'pr-new' }] };
    return { rows: [] };
  });
}

test('a new pull request is inserted with its repo, module and connection, and its reviewers', async () => {
  const c = client();
  const out = await writePullRequest(c, { repo, message: parseMessage(prMessage()) });
  expect(out).toEqual({ written: ['pr-new'], skipped: null, inserted: true, jira: null });

  expect(c.calls[0].sql).toMatch(/pg_advisory_xact_lock/);
  expect(c.calls[0].values).toEqual(['pr:repo-1:42']);

  const ins = c.calls.find(x => x.sql.startsWith('INSERT INTO prs'));
  expect(ins.values.slice(0, 6)).toEqual(['p1', 42, 'repo-1', 'm1', 'conn-1', 9001]);
  expect(ins.values).toContain('2026-12-01'); // raised_date
  expect(ins.values).toContain('2026-12-02T10:00:00Z'); // github_updated_at

  const reviewers = c.calls.filter(x => x.sql.startsWith('INSERT INTO pr_reviewers')).map(x => x.values);
  expect(reviewers).toEqual([['p1', 'pr-new', 'rev1']]);
});

test('an existing row is updated only if its stored update time is not newer', async () => {
  const c = client({ existing: [{ id: 'pr-1' }] });
  const out = await writePullRequest(c, { repo, message: parseMessage(prMessage()) });
  expect(out.inserted).toBe(false);
  const upd = c.calls.find(x => x.sql.startsWith('UPDATE prs SET'));
  expect(upd.sql).toMatch(/github_updated_at IS NULL OR github_updated_at <= \$14/);
  expect(upd.values[0]).toBe('pr-1');
  // Hand-set columns are never overwritten.
  expect(upd.sql).not.toMatch(/\btype =|dev_sprint|target_release|linked_work_item_id/);
  expect(upd.sql).toMatch(/module_id = COALESCE\(module_id, \$3\)/);
});

test('a stale event writes nothing, reviewers included', async () => {
  const c = client({ existing: [{ id: 'pr-1' }], stale: true });
  const out = await writePullRequest(c, { repo, message: parseMessage(prMessage()) });
  expect(out).toEqual({ written: [], skipped: 'stale', inserted: false, jira: null });
  expect(c.calls.some(x => x.sql.startsWith('INSERT'))).toBe(false);
});

test('a hand-entered row is adopted only when the project has one GitHub repo', async () => {
  const one = client({ repoCount: 1 });
  await writePullRequest(one, { repo, message: parseMessage(prMessage()) });
  expect(one.calls.find(x => x.sql.startsWith('SELECT id, github_updated_at FROM prs')).values).toEqual(['p1', 42, 'repo-1', true, 'acme-org/web']);

  const two = client({ repoCount: 2 });
  await writePullRequest(two, { repo, message: parseMessage(prMessage()) });
  expect(two.calls.find(x => x.sql.startsWith('SELECT id, github_updated_at FROM prs')).values[3]).toBe(false);
});

test('an approving review sets the approved date and adds the reviewer', async () => {
  const c = client();
  const msg = parseMessage({ ...prMessage(), review: { reviewer: 'rev2', state: 'approved', submittedAt: '2026-12-03T09:00:00Z' } });
  await writePullRequest(c, { repo, message: msg });
  const ins = c.calls.find(x => x.sql.startsWith('INSERT INTO prs'));
  expect(ins.values.at(-1)).toBe('2026-12-03');
  const reviewers = c.calls.filter(x => x.sql.startsWith('INSERT INTO pr_reviewers')).map(x => x.values[2]);
  expect(reviewers.sort()).toEqual(['rev1', 'rev2']);
});

test('works where the sync service table is missing', async () => {
  const c = client({ connectionError: '42P01' });
  const out = await writePullRequest(c, { repo, message: parseMessage(prMessage()) });
  expect(out.inserted).toBe(true);
  expect(c.calls.find(x => x.sql.startsWith('INSERT INTO prs')).values[4]).toBeNull();
});

test('status follows GitHub state, most specific first', () => {
  expect(statusCandidate({ draft: true, merged: false, state: 'open' })).toBe('Draft');
  expect(statusCandidate({ draft: false, merged: true, state: 'closed' })).toBe('Merged');
  expect(statusCandidate({ draft: false, merged: false, state: 'closed' })).toBe('Closed');
  expect(statusCandidate({ draft: false, merged: false, state: 'open' })).toBe('Open');
});
