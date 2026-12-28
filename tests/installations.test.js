const { handleInstallationMessage } = require('../src/installations');
const { fakeClient, fakeTransaction } = require('./helpers');

function world({ linked = true, removed = false, detachedRows = [], attachById = [], attachByName = [] } = {}) {
  return fakeClient((sql) => {
    if (sql.startsWith('SELECT company_id, removed_at FROM github_installations')) {
      return { rows: linked ? [{ company_id: 'c1', removed_at: removed ? new Date() : null }] : [] };
    }
    if (sql.startsWith('UPDATE repos SET installation_id = NULL')) return { rows: detachedRows };
    if (sql.startsWith("UPDATE repos SET installation_id = $1 WHERE provider = 'github' AND external_id")) return { rows: attachById };
    if (sql.startsWith('UPDATE repos r SET installation_id')) return { rows: attachByName };
    return { rows: [], rowCount: 1 };
  });
}

const msg = (o) => ({ version: 1, source: 'webhook', installationId: 77, ...o });

test('an installation nobody linked is ignored', async () => {
  const c = world({ linked: false });
  const { transaction } = fakeTransaction(c);
  const out = await handleInstallationMessage(msg({ type: 'installation', action: 'deleted' }), { transaction });
  expect(out).toEqual({ outcome: 'ignored', reason: 'installation_not_linked' });
  expect(c.calls.some(x => x.sql.startsWith('UPDATE'))).toBe(false);
});

test('uninstall marks it removed, detaches repos under the company and pauses app-only sync', async () => {
  const c = world({ detachedRows: [{ project_id: 'p1', full_name: 'acme-org/web' }] });
  const { transaction } = fakeTransaction(c);
  const out = await handleInstallationMessage(msg({ type: 'installation', action: 'deleted' }), { transaction });
  expect(out).toEqual({ outcome: 'removed', repos: 1 });
  expect(c.calls.find(x => x.sql.startsWith('SELECT set_config')).values).toEqual(['app.company_id', 'c1']);
  expect(c.calls.some(x => x.sql.startsWith('UPDATE github_installations SET removed_at = now()'))).toBe(true);
  const pause = c.calls.find(x => x.sql.startsWith('UPDATE github_connections SET is_active = false'));
  expect(pause.sql).toMatch(/github_token IS NULL/);
  expect(pause.values).toEqual(['p1', 'acme-org/web']);
});

test('suspend and unsuspend', async () => {
  for (const [action, sql] of [['suspend', 'SET suspended_at = now()'], ['unsuspend', 'SET suspended_at = NULL']]) {
    const c = world();
    const { transaction } = fakeTransaction(c);
    await handleInstallationMessage(msg({ type: 'installation', action }), { transaction });
    expect(c.calls.some(x => x.sql.includes(sql))).toBe(true);
  }
});

test('repos added on GitHub are attached and get a sync connection; removed ones are detached', async () => {
  const c = world({
    attachById: [{ project_id: 'p1', external_id: '1' }],
    attachByName: [{ project_id: 'p2', external_id: '3' }],
    detachedRows: [{ project_id: 'p1', full_name: 'acme-org/old' }],
  });
  const { transaction } = fakeTransaction(c);
  const out = await handleInstallationMessage(msg({
    type: 'installation_repositories',
    added: [{ id: 1, fullName: 'acme-org/web' }, { id: 3, fullName: 'acme-org/api' }],
    removed: [{ id: 2, fullName: 'acme-org/old' }],
  }), { transaction });
  expect(out).toEqual({ outcome: 'repos_changed', attached: 2, detached: 1 });
  const inserts = c.calls.filter(x => x.sql.startsWith('INSERT INTO github_connections')).map(x => x.values);
  expect(inserts).toEqual([['p1', 'acme-org', 'web'], ['p2', 'acme-org', 'api']]);
});

test('repo changes on a removed installation are ignored', async () => {
  const c = world({ removed: true });
  const { transaction } = fakeTransaction(c);
  const out = await handleInstallationMessage(msg({ type: 'installation_repositories', added: [{ id: 1, fullName: 'a/b' }], removed: [] }), { transaction });
  expect(out).toEqual({ outcome: 'ignored', reason: 'installation_removed' });
});
