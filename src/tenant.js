// Finds which company and project a GitHub event belongs to.
//
// The company comes only from github_installations: a row the ProjectPulse
// app writes after it has confirmed, through GitHub, that the company's
// admin can see that installation. Nothing in the message itself can choose
// the company, so a forged or misrouted event can't land in another
// tenant's data.

// github_installations has no row-level security (the app's webhook has no
// signed-in user either); every query here filters by installation id.
const INSTALLATION_SQL = `
  SELECT company_id, removed_at, suspended_at
  FROM github_installations
  WHERE installation_id = $1
`;

// Runs with app.company_id set, so the repos row-level security policy
// limits it to that company's projects.
const REPO_SQL = `
  SELECT r.id, r.project_id, r.module_id, r.full_name, r.sync_enabled,
         r.jira_project_keys, r.jira_key_pattern
  FROM repos r
  WHERE r.provider = 'github'
    AND r.installation_id = $1
    AND r.external_id = $2
`;

/**
 * Returns { companyId } for an installation that is linked and active, or
 * null with a reason.
 */
async function findInstallation(client, installationId) {
  const { rows } = await client.query(INSTALLATION_SQL, [String(installationId)]);
  const row = rows[0];
  if (!row) return { tenant: null, reason: 'installation_not_linked' };
  if (row.removed_at) return { tenant: null, reason: 'installation_removed' };
  if (row.suspended_at) return { tenant: null, reason: 'installation_suspended' };
  return { tenant: { companyId: row.company_id }, reason: null };
}

/**
 * Returns the ProjectPulse repo row this GitHub repo is connected to, within
 * the company already set on `client`, or null with a reason.
 */
async function findRepo(client, installationId, githubRepoId) {
  const { rows } = await client.query(REPO_SQL, [String(installationId), String(githubRepoId)]);
  const row = rows[0];
  if (!row) return { repo: null, reason: 'repo_not_connected' };
  if (row.sync_enabled === false) return { repo: null, reason: 'repo_sync_off' };
  return {
    repo: {
      id: row.id,
      projectId: row.project_id,
      moduleId: row.module_id,
      fullName: row.full_name,
      jiraProjectKeys: row.jira_project_keys || [],
      jiraKeyPattern: row.jira_key_pattern || null,
    },
    reason: null,
  };
}

module.exports = { findInstallation, findRepo };
