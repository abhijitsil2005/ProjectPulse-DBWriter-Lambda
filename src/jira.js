// Jira messages: issues into work items, joining a Jira site to a company,
// and uninstalls. Same rules as the GitHub side:
//
// - The company comes only from jira_connections, found by the installation
//   id Atlassian signed. A Jira site joins a company only with a one-time
//   code a Company Admin of that company made in ProjectPulse.
// - An issue is written only for a Jira project a Company Admin linked to a
//   ProjectPulse project (jira_project_links), under that project's
//   row-level security context.
// - An older update never overwrites a newer one (external_updated_at), so
//   order and repeats don't matter.
// - A work item someone typed by hand, or a placeholder the PR linker made,
//   with the same key is taken over, not duplicated. A hand-entered item is
//   never deleted by the sync.
const { withTransaction, setContext } = require('./db');

// Jira issue type -> ProjectPulse work item type. Epics and anything else
// are skipped in version 1: work items have no Epic type.
const TYPE_MAP = new Map([
  ['story', 'User Story'],
  ['bug', 'Bug'],
  ['task', 'Task'],
  ['sub-task', 'Task'],
  ['subtask', 'Task'],
]);

const CATEGORY_MAP = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

function mapType(issueType) {
  return TYPE_MAP.get(String(issueType || '').trim().toLowerCase()) || null;
}

const CONNECTION_SQL = `
  SELECT company_id, cloud_id, removed_at FROM jira_connections WHERE installation_id = $1
`;

const PROJECT_LINK_SQL = `
  SELECT project_id FROM jira_project_links
  WHERE installation_id = $1 AND company_id = $2 AND jira_project_key = $3
`;

const FIND_BY_ID_SQL = `
  SELECT id, item_type, source, external_id, external_updated_at
  FROM work_items
  WHERE project_id = $1 AND external_id = $2 AND deleted_at IS NULL
  LIMIT 1
`;

// A row with the same key and no Jira id yet: hand-entered, or a placeholder
// made when a pull request named this key before the issue synced.
const FIND_BY_KEY_SQL = `
  SELECT id, item_type, source, external_id, external_updated_at
  FROM work_items
  WHERE project_id = $1 AND upper(external_key) = $2 AND external_id IS NULL AND deleted_at IS NULL
  ORDER BY created_at ASC
  LIMIT 1
`;

const PARENT_SQL = `
  SELECT id FROM work_items
  WHERE project_id = $1 AND upper(external_key) = $2 AND item_type = 'User Story' AND deleted_at IS NULL
  ORDER BY created_at ASC
  LIMIT 1
`;

const UPDATE_SQL = `
  UPDATE work_items
  SET item_type = $2, external_key = $3, title = $4, status = $5, status_category = $6,
      parent_id = $7, external_id = $8, external_updated_at = $9, source = 'sync', updated_at = now()
  WHERE id = $1
`;

const INSERT_SQL = `
  INSERT INTO work_items (project_id, item_type, external_key, title, status, status_category,
                          parent_id, external_id, external_updated_at, source)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'sync')
  RETURNING id
`;

// Row-level security hides a deleted row, so a plain UPDATE can't make
// that change; the app uses this same function (ProjectPulse
// db/add-soft-delete.sql), which checks the row is in the project set on
// this session. deleted_by points at a ProjectPulse user, so it stays empty.
const DELETE_SQL = `
  SELECT soft_delete_project_scoped('work_items', $1, NULL) AS ok
`;

const UNIQUE_VIOLATION = '23505';

// Runs one write; if another live work item in the project already has
// this key (work_items is unique on project + key), skips it instead of
// failing the message forever. Happens only when a moved issue takes a key
// someone typed by hand.
async function writeOrSkip(client, sql, values) {
  await client.query('SAVEPOINT jira_write');
  try {
    await client.query(sql, values);
    await client.query('RELEASE SAVEPOINT jira_write');
    return true;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT jira_write');
    if (err.code === UNIQUE_VIOLATION) return false;
    throw err;
  }
}

async function findConnection(client, message) {
  const { rows } = await client.query(CONNECTION_SQL, [message.installationId]);
  const row = rows[0];
  if (!row) return { companyId: null, reason: 'jira_site_not_linked' };
  if (row.removed_at) return { companyId: null, reason: 'jira_site_removed' };
  if (message.cloudId && row.cloud_id !== message.cloudId) return { companyId: null, reason: 'jira_site_mismatch' };
  return { companyId: row.company_id, reason: null };
}

async function handleJiraIssueMessage(message, { transaction = withTransaction } = {}) {
  const { issue } = message;
  return transaction({}, async client => {
    const conn = await findConnection(client, message);
    if (!conn.companyId) return { outcome: 'ignored', reason: conn.reason };

    await setContext(client, { company_id: conn.companyId });
    const link = await client.query(PROJECT_LINK_SQL, [message.installationId, conn.companyId, issue.projectKey]);
    const projectId = link.rows[0]?.project_id;
    if (!projectId) return { outcome: 'ignored', reason: 'jira_project_not_linked' };

    await setContext(client, { project_id: projectId });
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`jira:${projectId}:${issue.id}`]);

    let existing = (await client.query(FIND_BY_ID_SQL, [projectId, issue.id])).rows[0];
    if (issue.deleted) {
      // Only an item the sync owns is deleted; a hand-entered one stays.
      if (!existing) return { outcome: 'skipped', reason: 'not_synced' };
      await client.query(DELETE_SQL, [existing.id]);
      return { outcome: 'deleted', key: issue.key };
    }

    const itemType = mapType(issue.issueType);
    if (!itemType) return { outcome: 'skipped', reason: 'unsupported_issue_type' };

    if (!existing) existing = (await client.query(FIND_BY_KEY_SQL, [projectId, issue.key])).rows[0];
    if (existing && existing.external_updated_at
        && new Date(existing.external_updated_at).getTime() >= new Date(issue.updatedAt).getTime()) {
      return { outcome: 'skipped', reason: 'stale' };
    }

    // ProjectPulse keeps two levels: a Task or Bug may sit under a User
    // Story in the same project; a User Story has no parent.
    let parentId = null;
    if (itemType !== 'User Story' && issue.parentKey) {
      const parent = await client.query(PARENT_SQL, [projectId, issue.parentKey]);
      parentId = parent.rows[0]?.id || null;
    }

    const status = issue.statusName;
    const category = issue.statusCategory ? CATEGORY_MAP[issue.statusCategory] : null;
    if (existing) {
      const ok = await writeOrSkip(client, UPDATE_SQL, [
        existing.id, itemType, issue.key, issue.summary, status, category, parentId, issue.id, issue.updatedAt,
      ]);
      if (!ok) return { outcome: 'skipped', reason: 'key_taken', key: issue.key };
      return { outcome: 'updated', key: issue.key, adopted: !existing.external_id };
    }
    const ok = await writeOrSkip(client, INSERT_SQL, [
      projectId, itemType, issue.key, issue.summary, status, category, parentId, issue.id, issue.updatedAt,
    ]);
    if (!ok) return { outcome: 'skipped', reason: 'key_taken', key: issue.key };
    return { outcome: 'inserted', key: issue.key };
  });
}

const CODE_SQL = `
  SELECT id, company_id FROM jira_link_codes
  WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
  FOR UPDATE
`;

const CONNECTION_LOCK_SQL = `
  SELECT company_id, removed_at FROM jira_connections WHERE installation_id = $1 FOR UPDATE
`;

const SAVE_CONNECTION_SQL = `
  INSERT INTO jira_connections (installation_id, company_id, cloud_id, site_url)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (installation_id) DO UPDATE
    SET company_id = EXCLUDED.company_id, cloud_id = EXCLUDED.cloud_id,
        site_url = COALESCE(EXCLUDED.site_url, jira_connections.site_url), removed_at = NULL
`;

const USE_CODE_SQL = `
  UPDATE jira_link_codes SET used_at = now(), used_by_installation = $2 WHERE id = $1
`;

async function handleJiraLinkMessage(message, { transaction = withTransaction } = {}) {
  return transaction({}, async client => {
    const code = (await client.query(CODE_SQL, [message.codeHash])).rows[0];
    if (!code) return { outcome: 'rejected', reason: 'code_invalid_or_expired' };

    const current = (await client.query(CONNECTION_LOCK_SQL, [message.installationId])).rows[0];
    if (current && !current.removed_at && current.company_id !== code.company_id) {
      // The code stays unused, so the right company can still use it.
      return { outcome: 'rejected', reason: 'jira_site_linked_elsewhere' };
    }
    await client.query(SAVE_CONNECTION_SQL, [message.installationId, code.company_id, message.cloudId, message.siteUrl]);
    await client.query(USE_CODE_SQL, [code.id, message.installationId]);
    return { outcome: 'linked', companyId: code.company_id };
  });
}

async function handleJiraUninstallMessage(message, { transaction = withTransaction } = {}) {
  return transaction({}, async client => {
    const { rowCount } = await client.query(
      'UPDATE jira_connections SET removed_at = now() WHERE installation_id = $1 AND removed_at IS NULL',
      [message.installationId]
    );
    return rowCount ? { outcome: 'removed' } : { outcome: 'ignored', reason: 'jira_site_not_linked' };
  });
}

async function handleJiraMessage(message, deps) {
  if (message.type === 'jira_issue') return handleJiraIssueMessage(message, deps);
  if (message.type === 'jira_link') return handleJiraLinkMessage(message, deps);
  return handleJiraUninstallMessage(message, deps);
}

module.exports = { handleJiraMessage, handleJiraIssueMessage, handleJiraLinkMessage, handleJiraUninstallMessage, mapType };
