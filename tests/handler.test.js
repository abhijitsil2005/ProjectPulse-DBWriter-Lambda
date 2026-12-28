const { handler, handlePullRequestMessage } = require('../src/handler');
const { fakeClient, fakeTransaction, prMessage } = require('./helpers');

const REPO = { id: 'repo-1', project_id: 'p1', module_id: 'm1', full_name: 'acme-org/web', sync_enabled: true };

function world({ installation = { company_id: 'c1', removed_at: null, suspended_at: null }, repo = REPO, existing = [], stored = {} } = {}) {
  return fakeClient((sql) => {
    if (sql.startsWith('SELECT company_id, removed_at, suspended_at FROM github_installations')) return { rows: installation ? [installation] : [] };
    if (sql.startsWith('SELECT r.id, r.project_id')) return { rows: repo ? [repo] : [] };
    if (sql.startsWith('SELECT name FROM pr_statuses')) return { rows: [{ name: 'Open' }] };
    if (sql.startsWith('SELECT id FROM github_connections')) return { rows: [{ id: 'conn-1' }] };
    if (sql.startsWith('SELECT count(*)::int AS n FROM repos')) return { rows: [{ n: 1 }] };
    if (sql.startsWith('SELECT id, github_updated_at FROM prs')) return { rows: existing };
    if (sql.startsWith('UPDATE prs SET')) return stored.stale ? { rows: [] } : { rows: [{ id: 'pr-1' }] };
    if (sql.startsWith('INSERT INTO prs')) return { rows: [{ id: 'pr-new' }] };
    return { rows: [], rowCount: 0 };
  });
}

describe('pull request messages', () => {
  test('company comes from the linked installation and narrows the context step by step', async () => {
    const client = world();
    const { transaction } = fakeTransaction(client);
    const out = await handlePullRequestMessage(prMessage(), { transaction });
    expect(out).toEqual({ outcome: 'inserted', rows: 1 });

    const sets = client.calls.filter(c => c.sql.startsWith('SELECT set_config')).map(c => c.values);
    expect(sets).toEqual([['app.company_id', 'c1'], ['app.project_id', 'p1']]);

    const repoLookup = client.calls.find(c => c.sql.startsWith('SELECT r.id, r.project_id'));
    expect(repoLookup.values).toEqual(['77', '555']);
    // The company was set before the repo lookup, so RLS limits it to that company.
    const order = client.calls.map(c => c.sql.slice(0, 30));
    expect(order.indexOf('SELECT set_config($1, $2, true')).toBeLessThan(order.findIndex(s => s.startsWith('SELECT r.id, r.project_id')));
  });

  test.each([
    ['not linked', { installation: null }, 'installation_not_linked'],
    ['removed', { installation: { company_id: 'c1', removed_at: new Date(), suspended_at: null } }, 'installation_removed'],
    ['suspended', { installation: { company_id: 'c1', removed_at: null, suspended_at: new Date() } }, 'installation_suspended'],
    ['repo not connected', { repo: null }, 'repo_not_connected'],
    ['sync off', { repo: { ...REPO, sync_enabled: false } }, 'repo_sync_off'],
  ])('ignores an event when the installation is %s, and writes nothing', async (_n, opts, reason) => {
    const client = world(opts);
    const { transaction } = fakeTransaction(client);
    const out = await handlePullRequestMessage(prMessage(), { transaction });
    expect(out).toEqual({ outcome: 'ignored', reason });
    expect(client.calls.some(c => /^(INSERT|UPDATE) /.test(c.sql))).toBe(false);
  });

  test('an older event than the stored one is skipped', async () => {
    const client = world({ existing: [{ id: 'pr-1', github_updated_at: new Date('2026-12-05T00:00:00Z') }], stored: { stale: true } });
    const { transaction } = fakeTransaction(client);
    const out = await handlePullRequestMessage(prMessage(), { transaction });
    expect(out).toEqual({ outcome: 'skipped', reason: 'stale' });
    expect(client.calls.some(c => c.sql.startsWith('INSERT INTO pr_reviewers'))).toBe(false);
  });
});

describe('handler', () => {
  test('reports only the failed messages so the rest are not retried', async () => {
    const client = world();
    const { transaction } = fakeTransaction(client);
    const event = {
      Records: [
        { messageId: 'ok', body: JSON.stringify(prMessage()) },
        { messageId: 'bad', body: '{"version":1,"type":"push"}' },
        { messageId: 'ok2', body: JSON.stringify(prMessage()) },
      ],
    };
    const out = await handler(event, {}, { transaction });
    expect(out).toEqual({ batchItemFailures: [{ itemIdentifier: 'bad' }] });
  });

  test('a database error fails that message', async () => {
    const client = world();
    const broken = async () => { throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }); };
    const out = await handler({ Records: [{ messageId: 'm1', body: JSON.stringify(prMessage()) }] }, {}, { transaction: broken });
    expect(out.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
    expect(client.calls).toHaveLength(0);
  });
});
