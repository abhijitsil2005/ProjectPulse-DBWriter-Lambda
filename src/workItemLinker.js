// Links a synced pull request to the Jira work item its title, branch or
// description names, the way the ProjectPulse app links a PR created there
// (routes/prRoutes.js, POST /).
//
// Rules:
// - Only for repos with Jira project keys set (repos.jira_project_keys).
//   Without that list, any word shaped like a key ("UTF-8", "ES-2022") would
//   create a work item, and every synced PR would be scanned.
// - Never replaces a link: only a PR with no linked work item gets one, so a
//   link someone set or changed in ProjectPulse stays as they left it.
// - Uses the project's existing work item for that key when there is one
//   (hand-entered or synced). Otherwise it creates a placeholder Task named
//   after the PR, marked source 'sync', which the Jira sync can fill in later.
// - A transaction-scoped advisory lock per project + key stops two PRs that
//   name the same new key from creating it twice.
const { extractJiraKey } = require('./jiraMapping');
const logger = require('./logger');

const FIND_SQL = `
  SELECT id FROM work_items
  WHERE project_id = $1 AND upper(external_key) = $2 AND deleted_at IS NULL
  ORDER BY created_at ASC
  LIMIT 1
`;

const INSERT_SQL = `
  INSERT INTO work_items (project_id, item_type, external_key, title, source)
  VALUES ($1, 'Task', $2, $3, 'sync')
  RETURNING id
`;

const LINK_SQL = `
  UPDATE prs SET linked_work_item_id = $1
  WHERE id = ANY($2::uuid[]) AND linked_work_item_id IS NULL
  RETURNING id
`;

function findKey(repo, pr) {
  const keys = repo.jiraProjectKeys || [];
  if (!keys.length) return null;
  try {
    return extractJiraKey({
      title: pr.title,
      branch: pr.headRef,
      body: pr.body,
      allowedProjectKeys: keys,
      pattern: repo.jiraKeyPattern || undefined,
    });
  } catch (err) {
    // An invalid custom pattern is a setup problem in one repo. Skip the
    // link rather than fail the message, so the PR itself is still saved.
    logger.warn('jira_pattern_invalid', { repoId: repo.id, error: err.message });
    return null;
  }
}

/**
 * Links each of `prIds` (rows just written for `pr`) that has no work item
 * yet. `client` must be in the project's row-level security context.
 * Returns { workItemId, key, linked } or null when no key applies.
 */
async function linkJiraWorkItem(client, { repo, pr, prIds }) {
  if (!prIds.length) return null;
  const found = findKey(repo, pr);
  if (!found) return null;

  const projectId = repo.projectId;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`wi:${projectId}:${found.key}`]);

  let { rows } = await client.query(FIND_SQL, [projectId, found.key]);
  if (!rows.length) {
    ({ rows } = await client.query(INSERT_SQL, [projectId, found.key, pr.title || null]));
  }
  const workItemId = rows[0].id;

  const linked = await client.query(LINK_SQL, [workItemId, prIds]);
  return { workItemId, key: found.key, linked: linked.rows.length };
}

module.exports = { linkJiraWorkItem, findKey };
