// The Jira side of the processor against a real Postgres, as the limited
// pr_writer user with row-level security on. Skipped unless
// TEST_PG_ADMIN_URL is set (see tests/integration.test.js).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Client, Pool } = require('pg');

const ADMIN = process.env.TEST_PG_ADMIN_URL;
const run = ADMIN ? describe : describe.skip;

const INST = 'ari:cloud:ecosystem::installation/11111111-2222-3333-4444-555555555555';
const OTHER_INST = 'ari:cloud:ecosystem::installation/99999999-2222-3333-4444-555555555555';
const CLOUD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

run('Jira sync against Postgres (as pr_writer, RLS on)', () => {
  let admin;
  let writerPool;
  let handler;
  const ids = {};
  const q = async (sql, params) => (await admin.query(sql, params)).rows;
  const send = (body, id = 'm') => handler({ Records: [{ messageId: id, body: JSON.stringify(body) }] });

  function issue(o = {}, inst = INST) {
    return {
      version: 1, type: 'jira_issue', source: 'webhook', installationId: inst, cloudId: CLOUD,
      issue: { id: '10042', key: 'PAY-123', summary: 'Card PIN reset', issueType: 'Story', statusName: 'In Review',
        statusCategory: 'indeterminate', updatedAt: '2026-12-31T10:00:00Z', ...o },
    };
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: ADMIN });
    await admin.connect();
    await admin.query(fs.readFileSync(path.join(__dirname, 'fixtures/schema.sql'), 'utf8'));
    const [acme] = await q("INSERT INTO companies (name) VALUES ('Acme') RETURNING id");
    const [other] = await q("INSERT INTO companies (name) VALUES ('Other') RETURNING id");
    const [p1] = await q('INSERT INTO projects (company_id, name) VALUES ($1, $2) RETURNING id', [acme.id, 'Payments']);
    const [p2] = await q('INSERT INTO projects (company_id, name) VALUES ($1, $2) RETURNING id', [other.id, 'Theirs']);
    Object.assign(ids, { acme: acme.id, other: other.id, p1: p1.id, p2: p2.id });

    writerPool = new Pool({
      host: process.env.TEST_PG_HOST, port: Number(process.env.TEST_PG_PORT || 5432),
      database: process.env.TEST_PG_DB || 'postgres', user: 'pr_writer', max: 2,
    });
    const db = require('../src/db');
    const transaction = (ctx, fn) => db.withTransaction(ctx, fn, { db: writerPool });
    const mod = require('../src/handler');
    handler = (event) => mod.handler(event, {}, { transaction });
  });

  afterAll(async () => {
    await writerPool?.end();
    await admin?.end();
  });

  test('a link code joins the site to the company that made it, once', async () => {
    const hash = crypto.createHash('sha256').update('AB12CD34EF56').digest('hex');
    await q("INSERT INTO jira_link_codes (company_id, code_hash, expires_at) VALUES ($1, $2, now() + interval '15 minutes')", [ids.acme, hash]);
    const link = { version: 1, type: 'jira_link', source: 'webhook', installationId: INST, cloudId: CLOUD, siteUrl: 'https://acme.atlassian.net', codeHash: hash };
    expect((await send(link)).batchItemFailures).toEqual([]);
    expect(await q('SELECT company_id, cloud_id, site_url FROM jira_connections')).toEqual([{ company_id: ids.acme, cloud_id: CLOUD, site_url: 'https://acme.atlassian.net' }]);
    // Used up: the same code can't join another site.
    await send({ ...link, installationId: OTHER_INST });
    expect(await q('SELECT count(*)::int AS n FROM jira_connections')).toEqual([{ n: 1 }]);
  });

  test('an expired code links nothing', async () => {
    const hash = crypto.createHash('sha256').update('OLDCODE').digest('hex');
    await q("INSERT INTO jira_link_codes (company_id, code_hash, expires_at) VALUES ($1, $2, now() - interval '1 minute')", [ids.other, hash]);
    await send({ version: 1, type: 'jira_link', source: 'webhook', installationId: OTHER_INST, cloudId: CLOUD, codeHash: hash });
    expect(await q('SELECT count(*)::int AS n FROM jira_connections WHERE installation_id = $1', [OTHER_INST])).toEqual([{ n: 0 }]);
  });

  test('issues from a Jira project nobody linked are not written', async () => {
    await send(issue());
    expect(await q('SELECT count(*)::int AS n FROM work_items')).toEqual([{ n: 0 }]);
  });

  test('after linking PAY, a story syncs in; a newer update wins and an older one is ignored', async () => {
    await q("INSERT INTO jira_project_links (company_id, installation_id, jira_project_key, project_id) VALUES ($1, $2, 'PAY', $3)", [ids.acme, INST, ids.p1]);
    await send(issue());
    await send(issue({ summary: 'Card PIN reset v2', statusName: 'Done', statusCategory: 'done', updatedAt: '2026-12-31T11:00:00Z' }));
    await send(issue({ summary: 'stale', updatedAt: '2026-12-31T09:00:00Z' }));
    expect(await q('SELECT project_id, item_type, external_key, title, status, status_category, external_id, source FROM work_items')).toEqual([{
      project_id: ids.p1, item_type: 'User Story', external_key: 'PAY-123', title: 'Card PIN reset v2', status: 'Done',
      status_category: 'Done', external_id: '10042', source: 'sync',
    }]);
  });

  test('a placeholder made by a pull request is filled in, and a sub-task hangs under its story', async () => {
    await q("INSERT INTO work_items (project_id, item_type, external_key, title, source) VALUES ($1, 'Task', 'PAY-200', 'PR title', 'sync')", [ids.p1]);
    await send(issue({ id: '10200', key: 'PAY-200', summary: 'Export to CSV', issueType: 'Sub-task', parentKey: 'PAY-123' }));
    const rows = await q("SELECT w.title, w.external_id, p.external_key AS parent FROM work_items w LEFT JOIN work_items p ON p.id = w.parent_id WHERE w.external_key = 'PAY-200'");
    expect(rows).toEqual([{ title: 'Export to CSV', external_id: '10200', parent: 'PAY-123' }]);
  });

  test('a deleted issue is soft-deleted; another company\'s project is never touched', async () => {
    await q("INSERT INTO work_items (project_id, item_type, external_key, title) VALUES ($1, 'Bug', 'PAY-200', 'theirs')", [ids.p2]);
    await send(issue({ id: '10200', key: 'PAY-200', deleted: true, updatedAt: null }));
    expect(await q("SELECT project_id, deleted_at IS NOT NULL AS gone FROM work_items WHERE external_key = 'PAY-200' ORDER BY title")).toEqual([
      { project_id: ids.p1, gone: true },
      { project_id: ids.p2, gone: false },
    ]);
  });

  test('uninstall stops the sync for that site', async () => {
    await send({ version: 1, type: 'jira_uninstall', source: 'webhook', installationId: INST });
    await send(issue({ id: '10300', key: 'PAY-300', updatedAt: '2027-01-01T00:00:00Z' }));
    expect(await q("SELECT count(*)::int AS n FROM work_items WHERE external_key = 'PAY-300'")).toEqual([{ n: 0 }]);
  });
});
