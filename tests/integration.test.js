// Runs the processor against a real Postgres, as the limited pr_writer user
// with row-level security on. Skipped unless TEST_PG_ADMIN_URL is set, e.g.
//   TEST_PG_ADMIN_URL=postgres://postgres@localhost:5432/postgres \
//   TEST_PG_HOST=localhost TEST_PG_PORT=5432 TEST_PG_DB=postgres npm test
const fs = require('fs');
const path = require('path');
const { Client, Pool } = require('pg');

const ADMIN = process.env.TEST_PG_ADMIN_URL;
const run = ADMIN ? describe : describe.skip;

run('processor against Postgres (as pr_writer, RLS on)', () => {
  let admin;
  let writerPool;
  let handler;
  const ids = {};

  async function q(sql, params) {
    return (await admin.query(sql, params)).rows;
  }

  function prMsg(o = {}) {
    const pr = {
      id: 9001, number: 42, title: 'Add login', body: 'b', state: 'open', draft: false, merged: false,
      createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-02T10:00:00Z', mergedAt: null, closedAt: null,
      headRef: 'f', baseRef: 'main', headSha: 'abc', htmlUrl: 'https://github.com/acme/web/pull/42',
      author: 'dev1', labels: ['x'], requestedReviewers: ['rev1'], ...(o.pullRequest || {}),
    };
    return JSON.stringify({
      version: 1, type: 'pull_request', source: 'webhook', installationId: o.installationId || 77,
      repository: o.repository || { id: 555, fullName: 'acme/web' }, pullRequest: pr, review: o.review,
    });
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: ADMIN });
    await admin.connect();
    await admin.query(fs.readFileSync(path.join(__dirname, 'fixtures/schema.sql'), 'utf8'));
    const [acme] = await q("INSERT INTO companies (name) VALUES ('Acme') RETURNING id");
    const [other] = await q("INSERT INTO companies (name) VALUES ('Other') RETURNING id");
    const [p1] = await q('INSERT INTO projects (company_id, name) VALUES ($1, $2) RETURNING id', [acme.id, 'Web']);
    const [p2] = await q('INSERT INTO projects (company_id, name) VALUES ($1, $2) RETURNING id', [other.id, 'Theirs']);
    const [m1] = await q('INSERT INTO modules (project_id, name) VALUES ($1, $2) RETURNING id', [p1.id, 'Core']);
    await q('INSERT INTO github_installations (installation_id, company_id) VALUES (77, $1), (88, $2)', [acme.id, other.id]);
    const [r1] = await q("INSERT INTO repos (project_id, module_id, external_id, full_name, installation_id) VALUES ($1, $2, '555', 'acme/web', 77) RETURNING id", [p1.id, m1.id]);
    await q("INSERT INTO repos (project_id, external_id, full_name, installation_id) VALUES ($1, '666', 'other/app', 88)", [p2.id]);
    await q("INSERT INTO pr_statuses (project_id, name) VALUES ($1, 'Open'), ($1, 'Merged')", [p1.id]);
    // A row someone entered by hand before GitHub was connected.
    await q("INSERT INTO prs (project_id, pr_number, title, dev_sprint, type) VALUES ($1, 42, 'typed by hand', 'Sprint 7', 'Bug')", [p1.id]);
    Object.assign(ids, { acme: acme.id, other: other.id, p1: p1.id, p2: p2.id, m1: m1.id, r1: r1.id });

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

  test('adopts the hand-entered row, keeps its sprint and type, and links the repo and module', async () => {
    const out = await handler({ Records: [{ messageId: 'a', body: prMsg() }] });
    expect(out.batchItemFailures).toEqual([]);
    const rows = await q('SELECT * FROM prs WHERE project_id = $1', [ids.p1]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repo_id: ids.r1, module_id: ids.m1, title: 'Add login', dev_sprint: 'Sprint 7', type: 'Bug', status: 'Open', gh_pr_id: '9001' });
    const reviewers = await q('SELECT reviewer_name FROM pr_reviewers');
    expect(reviewers.map(r => r.reviewer_name)).toEqual(['rev1']);
  });

  test('an older event is ignored and a newer one wins', async () => {
    await handler({ Records: [{ messageId: 'b', body: prMsg({ pullRequest: { title: 'old', updatedAt: '2026-12-01T00:00:00Z' } }) }] });
    expect((await q('SELECT title FROM prs WHERE project_id = $1', [ids.p1]))[0].title).toBe('Add login');
    await handler({ Records: [{ messageId: 'c', body: prMsg({ pullRequest: { title: 'Merged login', state: 'closed', merged: true, mergedAt: '2026-12-04T00:00:00Z', closedAt: '2026-12-04T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z' } }) }] });
    const [row] = await q('SELECT title, status, is_merged, merged_date::text FROM prs WHERE project_id = $1', [ids.p1]);
    expect(row).toEqual({ title: 'Merged login', status: 'Merged', is_merged: true, merged_date: '2026-12-04' });
  });

  test('the same event twice changes nothing more', async () => {
    const body = prMsg({ pullRequest: { title: 'Merged login', state: 'closed', merged: true, mergedAt: '2026-12-04T00:00:00Z', closedAt: '2026-12-04T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z' } });
    await handler({ Records: [{ messageId: 'd1', body }, { messageId: 'd2', body }] });
    expect(await q('SELECT count(*)::int AS n FROM prs')).toEqual([{ n: 1 }]);
  });

  test('a repo from another company is never written, even with its id in the message', async () => {
    // Installation 77 is Acme's; repo 666 belongs to Other's project.
    const out = await handler({ Records: [{ messageId: 'e', body: prMsg({ repository: { id: 666, fullName: 'other/app' } }) }] });
    expect(out.batchItemFailures).toEqual([]);
    expect(await q('SELECT count(*)::int AS n FROM prs WHERE project_id = $1', [ids.p2])).toEqual([{ n: 0 }]);
  });

  test('an unlinked installation writes nothing', async () => {
    await handler({ Records: [{ messageId: 'f', body: prMsg({ installationId: 99 }) }] });
    expect(await q('SELECT count(*)::int AS n FROM prs')).toEqual([{ n: 1 }]);
  });

  test('a PR naming an allowed Jira key gets a placeholder work item, and a second PR reuses it', async () => {
    const [r2] = await q("INSERT INTO repos (project_id, external_id, full_name, installation_id, jira_project_keys) VALUES ($1, '777', 'acme/api', 77, '{PAY}') RETURNING id", [ids.p1]);
    // Another project's work item with the same key must never be used.
    await q("INSERT INTO work_items (project_id, item_type, external_key, title) VALUES ($1, 'Task', 'PAY-5', 'theirs')", [ids.p2]);
    const api = { id: 777, fullName: 'acme/api' };
    const first = prMsg({ repository: api, pullRequest: { id: 9101, number: 5, title: 'PAY-5 fix totals', updatedAt: '2026-12-10T00:00:00Z' } });
    const second = prMsg({ repository: api, pullRequest: { id: 9102, number: 6, title: 'Rounding', headRef: 'feature/PAY-5-rounding', updatedAt: '2026-12-10T00:00:00Z' } });
    const out = await handler({ Records: [{ messageId: 'j1', body: first }, { messageId: 'j2', body: second }] });
    expect(out.batchItemFailures).toEqual([]);
    const items = await q('SELECT id, item_type, external_key, title, source FROM work_items WHERE project_id = $1', [ids.p1]);
    expect(items).toEqual([expect.objectContaining({ item_type: 'Task', external_key: 'PAY-5', title: 'PAY-5 fix totals', source: 'sync' })]);
    const links = await q('SELECT pr_number, linked_work_item_id FROM prs WHERE repo_id = $1 ORDER BY pr_number', [r2.id]);
    expect(links).toEqual([{ pr_number: 5, linked_work_item_id: items[0].id }, { pr_number: 6, linked_work_item_id: items[0].id }]);
    ids.r2 = r2.id;
    ids.wi = items[0].id;
  });

  test('a link set in ProjectPulse is never replaced, and a repo without Jira keys links nothing', async () => {
    const [mine] = await q("INSERT INTO work_items (project_id, item_type, external_key, title) VALUES ($1, 'Bug', 'PAY-9', 'chosen by hand') RETURNING id", [ids.p1]);
    await q('UPDATE prs SET linked_work_item_id = $1 WHERE repo_id = $2 AND pr_number = 5', [mine.id, ids.r2]);
    await handler({ Records: [{ messageId: 'j3', body: prMsg({ repository: { id: 777, fullName: 'acme/api' }, pullRequest: { id: 9101, number: 5, title: 'PAY-5 fix totals again', updatedAt: '2026-12-11T00:00:00Z' } }) }] });
    expect((await q('SELECT linked_work_item_id FROM prs WHERE repo_id = $1 AND pr_number = 5', [ids.r2]))[0].linked_work_item_id).toBe(mine.id);

    await q("UPDATE repos SET jira_project_keys = '{}' WHERE id = $1", [ids.r2]);
    await handler({ Records: [{ messageId: 'j4', body: prMsg({ repository: { id: 777, fullName: 'acme/api' }, pullRequest: { id: 9103, number: 7, title: 'PAY-77 new thing', updatedAt: '2026-12-11T00:00:00Z' } }) }] });
    expect((await q('SELECT linked_work_item_id FROM prs WHERE repo_id = $1 AND pr_number = 7', [ids.r2]))[0].linked_work_item_id).toBeNull();
    expect(await q("SELECT count(*)::int AS n FROM work_items WHERE external_key = 'PAY-77'")).toEqual([{ n: 0 }]);
  });

  test('uninstall detaches the repo and later events are ignored', async () => {
    await admin.query("INSERT INTO github_connections (project_id, github_owner, github_repo) VALUES ($1, 'acme', 'web')", [ids.p1]);
    const body = JSON.stringify({ version: 1, type: 'installation', source: 'webhook', installationId: 77, action: 'deleted' });
    expect((await handler({ Records: [{ messageId: 'g', body }] })).batchItemFailures).toEqual([]);
    expect((await q('SELECT installation_id FROM repos WHERE id = $1', [ids.r1]))[0].installation_id).toBeNull();
    expect((await q('SELECT removed_at IS NOT NULL AS gone FROM github_installations WHERE installation_id = 77'))[0].gone).toBe(true);
    expect((await q("SELECT is_active FROM github_connections WHERE github_repo = 'web'"))[0].is_active).toBe(false);
    await handler({ Records: [{ messageId: 'h', body: prMsg({ pullRequest: { title: 'after uninstall', updatedAt: '2026-12-09T00:00:00Z' } }) }] });
    expect((await q('SELECT title FROM prs WHERE repo_id = $1', [ids.r1]))[0].title).toBe('Merged login');
  });
});
