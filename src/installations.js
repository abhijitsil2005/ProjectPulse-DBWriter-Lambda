// Installation events, moved here from the ProjectPulse app's own webhook
// (routes/githubAppRoutes.js in the ProjectPulse repo) once GitHub sends
// every event to the ingest Lambda. The rules are the same:
//
// - An installation nobody has linked is ignored. It's tied to a company
//   only through the app's verified setup step, never from a webhook.
// - Uninstalling marks the installation removed and detaches its repos.
// - Suspend / unsuspend set or clear suspended_at.
// - Repos added on GitHub are matched to repos already in ProjectPulse
//   (by GitHub id, or by name when the id isn't known yet) and given a
//   token-free sync connection; repos removed on GitHub are detached.
// - Sync connections that only worked through the app are switched off
//   when the app stops covering their repo. Token connections never change.

const { withTransaction, setContext } = require('./db');

const MISSING = new Set(['42P01', '42703', '42501', '23502']);

async function pauseAppOnlyConnections(client, rows) {
  for (const row of rows) {
    try {
      await client.query('SAVEPOINT pause_conn');
      await client.query(
        `UPDATE github_connections SET is_active = false, updated_at = now()
         WHERE project_id = $1 AND github_token IS NULL
           AND lower(github_owner || '/' || github_repo) = lower($2)`,
        [row.project_id, row.full_name]
      );
      await client.query('RELEASE SAVEPOINT pause_conn');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT pause_conn');
      if (!MISSING.has(err.code)) throw err;
    }
  }
}

async function ensureSyncConnection(client, projectId, fullName) {
  const [owner, repo] = fullName.split('/');
  try {
    await client.query('SAVEPOINT ensure_conn');
    await client.query(
      `INSERT INTO github_connections (project_id, github_owner, github_repo, github_token, is_active)
       VALUES ($1, $2, $3, NULL, true)
       ON CONFLICT (project_id, github_owner, github_repo)
       DO UPDATE SET is_active = true, updated_at = now()
       WHERE github_connections.github_token IS NULL`,
      [projectId, owner, repo]
    );
    await client.query('RELEASE SAVEPOINT ensure_conn');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT ensure_conn');
    if (!MISSING.has(err.code)) throw err;
  }
}

async function detach(client, installationId, githubRepoIds = null) {
  const { rows } = githubRepoIds
    ? await client.query(
        `UPDATE repos SET installation_id = NULL
         WHERE installation_id = $1 AND external_id = ANY($2::text[])
         RETURNING project_id, full_name`,
        [String(installationId), githubRepoIds.map(String)]
      )
    : await client.query(
        `UPDATE repos SET installation_id = NULL WHERE installation_id = $1
         RETURNING project_id, full_name`,
        [String(installationId)]
      );
  await pauseAppOnlyConnections(client, rows);
  return rows.length;
}

async function attach(client, installationId, added) {
  if (!added.length) return 0;
  const ids = added.map(r => String(r.id));
  const names = added.map(r => r.fullName);
  const byId = await client.query(
    `UPDATE repos SET installation_id = $1
     WHERE provider = 'github' AND external_id = ANY($2::text[])
     RETURNING project_id, external_id`,
    [String(installationId), ids]
  );
  let byName = { rows: [] };
  try {
    await client.query('SAVEPOINT attach_by_name');
    byName = await client.query(
      `UPDATE repos r SET installation_id = $1, external_id = g.id
       FROM unnest($2::text[], $3::text[]) AS g(id, full_name)
       WHERE r.provider = 'github' AND r.external_id IS NULL
         AND lower(r.full_name) = lower(g.full_name)
       RETURNING r.project_id, r.external_id`,
      [String(installationId), ids, names]
    );
    await client.query('RELEASE SAVEPOINT attach_by_name');
  } catch (err) {
    // Another project already holds that GitHub repo id (unique on
    // provider + external_id). Leave the name-only row for an admin.
    await client.query('ROLLBACK TO SAVEPOINT attach_by_name');
    if (err.code !== '23505') throw err;
  }
  const nameById = new Map(added.map(r => [String(r.id), r.fullName]));
  const matched = [...byId.rows, ...byName.rows];
  for (const row of matched) {
    const fullName = nameById.get(String(row.external_id));
    if (row.project_id && fullName) await ensureSyncConnection(client, row.project_id, fullName);
  }
  return matched.length;
}

/**
 * Handles a parsed installation or installation_repositories message.
 * Returns a short outcome for the log.
 */
async function handleInstallationMessage(message, { transaction = withTransaction } = {}) {
  const installationId = String(message.installationId);
  return transaction({}, async client => {
    // Look the company up first, outside any company context.
    const lookup = await findInstallationAny(client, installationId);
    if (!lookup) return { outcome: 'ignored', reason: 'installation_not_linked' };
    await setContext(client, { company_id: lookup.companyId });

    if (message.type === 'installation') {
      if (message.action === 'deleted') {
        await client.query('UPDATE github_installations SET removed_at = now() WHERE installation_id = $1', [installationId]);
        const n = await detach(client, installationId);
        return { outcome: 'removed', repos: n };
      }
      if (message.action === 'suspend') {
        await client.query('UPDATE github_installations SET suspended_at = now() WHERE installation_id = $1', [installationId]);
        return { outcome: 'suspended' };
      }
      if (message.action === 'unsuspend') {
        await client.query('UPDATE github_installations SET suspended_at = NULL WHERE installation_id = $1', [installationId]);
        return { outcome: 'unsuspended' };
      }
      return { outcome: 'ignored', reason: `action_${message.action}` };
    }
    // installation_repositories: only for an installation still in use.
    if (lookup.removed) return { outcome: 'ignored', reason: 'installation_removed' };
    const detached = message.removed.length ? await detach(client, installationId, message.removed.map(r => r.id)) : 0;
    const attached = await attach(client, installationId, message.added);
    return { outcome: 'repos_changed', attached, detached };
  });
}

// Like tenant.findInstallation, but also returns removed or suspended
// installations, since uninstall and unsuspend events act on those too.
async function findInstallationAny(client, installationId) {
  const { rows } = await client.query(
    'SELECT company_id, removed_at FROM github_installations WHERE installation_id = $1',
    [installationId]
  );
  if (!rows[0]) return null;
  return { companyId: rows[0].company_id, removed: Boolean(rows[0].removed_at) };
}

module.exports = { handleInstallationMessage, attach, detach, ensureSyncConnection, pauseAppOnlyConnections };
