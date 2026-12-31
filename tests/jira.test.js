const { parseMessage, InvalidMessageError } = require('../src/contract');
const { handleJiraIssueMessage, handleJiraLinkMessage, handleJiraUninstallMessage, mapType } = require('../src/jira');
const { fakeClient, fakeTransaction } = require('./helpers');

const INST = 'ari:cloud:ecosystem::installation/11111111-2222-3333-4444-555555555555';
const CLOUD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function issueMsg(issue = {}, o = {}) {
  return {
    version: 1, type: 'jira_issue', source: 'webhook', installationId: INST, cloudId: CLOUD,
    issue: {
      id: '10042', key: 'PAY-123', projectKey: 'PAY', summary: 'Card PIN reset', issueType: 'Story',
      statusName: 'In Review', statusCategory: 'indeterminate', parentKey: null,
      updatedAt: '2026-12-31T10:00:00Z', deleted: false, ...issue,
    },
    ...o,
  };
}

describe('Jira contract', () => {
  test('accepts a clean issue message and drops unknown fields', () => {
    const m = parseMessage(JSON.stringify({ ...issueMsg(), extra: 'x', issue: { ...issueMsg().issue, description: 'secret' } }));
    expect(m.issue).not.toHaveProperty('description');
    expect(m).not.toHaveProperty('extra');
    expect(m.issue.projectKey).toBe('PAY');
  });

  test.each([
    ['a GitHub-style installation id', { installationId: 77 }],
    ['a bad cloud id', { cloudId: 'x' }],
  ])('rejects %s', (_label, o) => {
    expect(() => parseMessage(issueMsg({}, o))).toThrow(InvalidMessageError);
  });

  test.each([
    ['a lower-case key', { key: 'pay-1' }],
    ['a project key that does not match the issue key', { projectKey: 'OPS' }],
    ['a non-numeric id', { id: 'abc' }],
    ['a local time', { updatedAt: '2026-12-31T10:00:00+0100' }],
    ['an unknown status category', { statusCategory: 'blocked' }],
    ['no updated time on a live issue', { updatedAt: null }],
  ])('rejects %s', (_label, issue) => {
    expect(() => parseMessage(issueMsg(issue))).toThrow(InvalidMessageError);
  });

  test('a deleted issue needs only id and key', () => {
    const m = parseMessage(issueMsg({ deleted: true, updatedAt: null, summary: null, issueType: null }));
    expect(m.issue.deleted).toBe(true);
  });

  test('link messages carry only a SHA-256 hash and a Jira Cloud address', () => {
    const base = { version: 1, type: 'jira_link', source: 'webhook', installationId: INST, cloudId: CLOUD };
    expect(parseMessage({ ...base, codeHash: 'a'.repeat(64), siteUrl: 'https://acme.atlassian.net' }).siteUrl).toBe('https://acme.atlassian.net');
    expect(() => parseMessage({ ...base, codeHash: 'AB12-CD34-EF56' })).toThrow(InvalidMessageError);
    expect(() => parseMessage({ ...base, codeHash: 'a'.repeat(64), siteUrl: 'https://evil.example.com' })).toThrow(InvalidMessageError);
  });

  test('types map to work items; epics are skipped', () => {
    expect(mapType('Story')).toBe('User Story');
    expect(mapType('Bug')).toBe('Bug');
    expect(mapType('Sub-task')).toBe('Task');
    expect(mapType('Epic')).toBeNull();
  });
});

describe('Jira issue handler', () => {
  function run(message, responder) {
    const client = fakeClient(responder);
    const { transaction } = fakeTransaction(client);
    return handleJiraIssueMessage(message, { transaction }).then(out => ({ out, client }));
  }

  test('an unlinked site writes nothing', async () => {
    const { out, client } = await run(issueMsg(), () => ({ rows: [] }));
    expect(out).toEqual({ outcome: 'ignored', reason: 'jira_site_not_linked' });
    expect(client.calls.some(c => /INSERT|UPDATE work_items/.test(c.sql))).toBe(false);
  });

  test('a site whose token names another cloud is ignored', async () => {
    const { out } = await run(issueMsg(), sql => (sql.includes('FROM jira_connections') ? { rows: [{ company_id: 'c1', cloud_id: 'other', removed_at: null }] } : { rows: [] }));
    expect(out.reason).toBe('jira_site_mismatch');
  });

  test('a Jira project nobody linked is ignored, after the company context is set', async () => {
    const { out, client } = await run(issueMsg(), sql => (sql.includes('FROM jira_connections') ? { rows: [{ company_id: 'c1', cloud_id: CLOUD }] } : { rows: [] }));
    expect(out.reason).toBe('jira_project_not_linked');
    const ctx = client.calls.find(c => c.sql.startsWith('SELECT set_config'));
    expect(ctx.values).toEqual(['app.company_id', 'c1']);
    const link = client.calls.find(c => c.sql.includes('FROM jira_project_links'));
    expect(link.values).toEqual([INST, 'c1', 'PAY']);
  });

  function linked(extra = () => null) {
    return (sql, values) => {
      if (sql.includes('FROM jira_connections')) return { rows: [{ company_id: 'c1', cloud_id: CLOUD }] };
      if (sql.includes('FROM jira_project_links')) return { rows: [{ project_id: 'p1' }] };
      return extra(sql, values) || { rows: [], rowCount: 1 };
    };
  }

  test('a new issue is inserted under the project context with only kept fields', async () => {
    const { out, client } = await run(issueMsg(), linked());
    expect(out).toEqual({ outcome: 'inserted', key: 'PAY-123' });
    const contexts = client.calls.filter(c => c.sql.startsWith('SELECT set_config')).map(c => c.values);
    expect(contexts).toContainEqual(['app.project_id', 'p1']);
    const insert = client.calls.find(c => c.sql.startsWith('INSERT INTO work_items'));
    expect(insert.values).toEqual(['p1', 'User Story', 'PAY-123', 'Card PIN reset', 'In Review', 'In Progress', null, '10042', '2026-12-31T10:00:00Z']);
  });

  test('a hand-entered item with the same key is taken over, not duplicated', async () => {
    const { out, client } = await run(issueMsg(), linked(sql => (sql.includes('upper(external_key) = $2 AND external_id IS NULL')
      ? { rows: [{ id: 'w9', external_id: null, external_updated_at: null }] } : null)));
    expect(out).toEqual({ outcome: 'updated', key: 'PAY-123', adopted: true });
    expect(client.calls.some(c => c.sql.startsWith('INSERT INTO work_items'))).toBe(false);
    expect(client.calls.find(c => c.sql.startsWith('UPDATE work_items SET item_type')).values[0]).toBe('w9');
  });

  test('an older update never overwrites a newer one', async () => {
    const { out, client } = await run(issueMsg({ updatedAt: '2026-12-30T00:00:00Z' }), linked(sql => (sql.includes('external_id = $2')
      ? { rows: [{ id: 'w1', external_id: '10042', external_updated_at: '2026-12-31T10:00:00Z' }] } : null)));
    expect(out).toEqual({ outcome: 'skipped', reason: 'stale' });
    expect(client.calls.some(c => c.sql.startsWith('UPDATE work_items SET item_type'))).toBe(false);
  });

  test('a sub-task gets its parent only when the parent is a synced User Story in the project', async () => {
    const { client } = await run(issueMsg({ issueType: 'Sub-task', key: 'PAY-124', id: '10043', parentKey: 'PAY-123' }), linked(sql => (sql.includes("item_type = 'User Story'") ? { rows: [{ id: 'story1' }] } : null)));
    const insert = client.calls.find(c => c.sql.startsWith('INSERT INTO work_items'));
    expect(insert.values[1]).toBe('Task');
    expect(insert.values[6]).toBe('story1');
  });

  test('epics are skipped', async () => {
    const { out } = await run(issueMsg({ issueType: 'Epic' }), linked());
    expect(out.reason).toBe('unsupported_issue_type');
  });

  test('a deleted issue soft-deletes only an item the sync owns', async () => {
    const del = issueMsg({ deleted: true });
    const none = await run(del, linked());
    expect(none.out).toEqual({ outcome: 'skipped', reason: 'not_synced' });
    const owned = await run(del, linked(sql => (sql.includes('external_id = $2') ? { rows: [{ id: 'w1', external_id: '10042' }] } : null)));
    expect(owned.out.outcome).toBe('deleted');
    expect(owned.client.calls.find(c => c.sql.includes('soft_delete_project_scoped')).values).toEqual(['w1']);
  });

  test('a key already used by another live item is skipped instead of failing forever', async () => {
    const { out } = await run(issueMsg(), linked(sql => {
      if (sql.startsWith('INSERT INTO work_items')) { const e = new Error('dup'); e.code = '23505'; throw e; }
      return null;
    }));
    expect(out).toEqual({ outcome: 'skipped', reason: 'key_taken', key: 'PAY-123' });
  });
});

describe('Jira link and uninstall handlers', () => {
  const linkMsg = { version: 1, type: 'jira_link', source: 'webhook', installationId: INST, cloudId: CLOUD, siteUrl: 'https://acme.atlassian.net', codeHash: 'f'.repeat(64) };

  function run(fn, message, responder) {
    const client = fakeClient(responder);
    const { transaction } = fakeTransaction(client);
    return fn(message, { transaction }).then(out => ({ out, client }));
  }

  test('an unknown, used or expired code links nothing', async () => {
    const { out, client } = await run(handleJiraLinkMessage, linkMsg, () => ({ rows: [] }));
    expect(out).toEqual({ outcome: 'rejected', reason: 'code_invalid_or_expired' });
    expect(client.calls.some(c => c.sql.startsWith('INSERT INTO jira_connections'))).toBe(false);
    expect(client.calls[0].sql).toMatch(/used_at IS NULL AND expires_at > now\(\)/);
  });

  test('a site already linked to another company is refused and the code stays unused', async () => {
    const { out, client } = await run(handleJiraLinkMessage, linkMsg, sql => {
      if (sql.includes('FROM jira_link_codes')) return { rows: [{ id: 'code1', company_id: 'c2' }] };
      if (sql.includes('FROM jira_connections')) return { rows: [{ company_id: 'c1', removed_at: null }] };
      return null;
    });
    expect(out.reason).toBe('jira_site_linked_elsewhere');
    expect(client.calls.some(c => c.sql.startsWith('UPDATE jira_link_codes'))).toBe(false);
  });

  test('a good code joins the site to the company that made it and is used up', async () => {
    const { out, client } = await run(handleJiraLinkMessage, linkMsg, sql => (sql.includes('FROM jira_link_codes') ? { rows: [{ id: 'code1', company_id: 'c2' }] } : null));
    expect(out).toEqual({ outcome: 'linked', companyId: 'c2' });
    expect(client.calls.find(c => c.sql.startsWith('INSERT INTO jira_connections')).values).toEqual([INST, 'c2', CLOUD, 'https://acme.atlassian.net']);
    expect(client.calls.find(c => c.sql.startsWith('UPDATE jira_link_codes')).values).toEqual(['code1', INST]);
  });

  test('uninstall marks the site removed', async () => {
    const { out } = await run(handleJiraUninstallMessage, { installationId: INST }, () => ({ rows: [], rowCount: 1 }));
    expect(out).toEqual({ outcome: 'removed' });
  });
});
