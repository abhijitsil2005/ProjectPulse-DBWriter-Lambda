// Writes one GitHub pull request into the prs table of one project.
//
// Rules:
// - A pull request is identified by its repo and number (repo_id +
//   pr_number). GitHub numbers restart at 1 in every repo, so the number
//   alone isn't enough once a project has two repos.
// - A row entered by hand (no repo_id yet) is adopted only when the project
//   has a single GitHub repo, so it can't be matched to the wrong repo.
// - Only a newer update wins: a row whose github_updated_at is later than
//   the incoming one is left alone. Events can arrive late, twice or out of
//   order (webhook retries, the hourly sweep), and the result is the same.
// - Only GitHub-sourced columns change. What people set in ProjectPulse
//   (type, sprints, release, work item, module once set) is never touched.
// - A transaction-scoped advisory lock per repo + number stops two
//   processors from inserting the same new pull request twice.
// - A PR with no work item yet is linked to the Jira key it names, when the
//   repo has Jira project keys set (see src/workItemLinker.js).

const { linkJiraWorkItem } = require('./workItemLinker');

const STATUS_SQL = `
  SELECT name FROM pr_statuses
  WHERE deleted_at IS NULL AND lower(name) = lower($1)
  LIMIT 1
`;

const REPO_COUNT_SQL = `
  SELECT count(*)::int AS n FROM repos WHERE project_id = $1 AND provider = 'github'
`;

const CONNECTION_SQL = `
  SELECT id FROM github_connections
  WHERE project_id = $1 AND lower(github_owner || '/' || github_repo) = lower($2)
  ORDER BY is_active DESC, created_at ASC
  LIMIT 1
`;

const FIND_SQL = `
  SELECT id, github_updated_at
  FROM prs
  WHERE project_id = $1 AND pr_number = $2 AND deleted_at IS NULL
    AND (repo_id = $3
         OR (repo_id IS NULL AND $4::boolean
             AND (repository IS NULL OR lower(repository) = lower($5))))
`;

// $1 id, then the shared values from buildValues() as $2..$23.
const UPDATE_SQL = `
  UPDATE prs SET
    repo_id = $2,
    module_id = COALESCE(module_id, $3),
    github_connection_id = COALESCE($4, github_connection_id),
    gh_pr_id = $5,
    title = $6,
    description = $7,
    repository = $8,
    github_author = $9,
    github_state = $10,
    is_draft = $11,
    is_merged = $12,
    raised_date = $13,
    github_updated_at = $14,
    merged_date = $15,
    closed_date = $16,
    source_branch = $17,
    target_branch = $18,
    github_url = $19,
    labels = $20::jsonb,
    commit_sha = $21,
    status = COALESCE($22, status),
    approved_date = COALESCE(approved_date, $23),
    github_synced_at = now()
  WHERE id = $1
    AND (github_updated_at IS NULL OR github_updated_at <= $14)
  RETURNING id
`;

// $1 project_id, $2 pr_number, then buildValues() as $3..$24.
const INSERT_SQL = `
  INSERT INTO prs (
    project_id, pr_number,
    repo_id, module_id, github_connection_id, gh_pr_id, title, description,
    repository, github_author, github_state, is_draft, is_merged,
    raised_date, github_updated_at, merged_date, closed_date,
    source_branch, target_branch, github_url, labels, commit_sha,
    status, approved_date, github_synced_at
  ) VALUES (
    $1, $2,
    $3, $4, $5, $6, $7, $8,
    $9, $10, $11, $12, $13,
    $14, $15, $16, $17,
    $18, $19, $20, $21::jsonb, $22,
    $23, $24, now()
  )
  RETURNING id
`;

// Additive only, like the old sync service: pr_reviewers doesn't tell
// hand-added reviewers from GitHub ones, so none are removed here.
const REVIEWER_SQL = `
  INSERT INTO pr_reviewers (project_id, pr_id, reviewer_name)
  VALUES ($1, $2, $3)
  ON CONFLICT (pr_id, reviewer_name) DO NOTHING
`;

function statusCandidate(pr) {
  if (pr.draft) return 'Draft';
  if (pr.merged) return 'Merged';
  return pr.state === 'closed' ? 'Closed' : 'Open';
}

function dateOnly(iso) {
  return iso ? iso.slice(0, 10) : null;
}

function buildValues({ repo, connectionId, message, status }) {
  const pr = message.pullRequest;
  const approvedAt = message.review?.state === 'approved'
    ? (message.review.submittedAt || pr.updatedAt)
    : null;
  return [
    repo.id,
    repo.moduleId,
    connectionId,
    pr.id,
    pr.title,
    pr.body,
    message.repository.fullName,
    pr.author,
    pr.state,
    pr.draft,
    pr.merged,
    dateOnly(pr.createdAt),
    pr.updatedAt,
    dateOnly(pr.mergedAt),
    dateOnly(pr.closedAt),
    pr.headRef,
    pr.baseRef,
    pr.htmlUrl,
    JSON.stringify(pr.labels),
    pr.headSha,
    status,
    dateOnly(approvedAt),
  ];
}

async function findConnectionId(client, projectId, fullName) {
  try {
    const { rows } = await client.query(CONNECTION_SQL, [projectId, fullName]);
    return rows[0]?.id || null;
  } catch (err) {
    // The sync service's table may not exist in every environment.
    if (err.code === '42P01' || err.code === '42501') return null;
    throw err;
  }
}

/**
 * Writes `message` (a parsed pull_request message) for `repo` (from
 * tenant.findRepo). `client` must already be inside a transaction with the
 * company's and the project's row-level security context set.
 *
 * Returns { written: [prIds], skipped: 'stale' | null, inserted: boolean,
 * jira: { workItemId, key, linked } | null }.
 */
async function writePullRequest(client, { repo, message }) {
  const pr = message.pullRequest;
  const projectId = repo.projectId;

  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`pr:${repo.id}:${pr.number}`]);

  const statusRow = await client.query(STATUS_SQL, [statusCandidate(pr)]);
  const status = statusRow.rows[0]?.name || null;
  const connectionId = await findConnectionId(client, projectId, message.repository.fullName);
  const { rows: countRows } = await client.query(REPO_COUNT_SQL, [projectId]);
  const singleRepo = (countRows[0]?.n || 0) <= 1;

  const values = buildValues({ repo, connectionId, message, status });
  const existing = await client.query(FIND_SQL, [projectId, pr.number, repo.id, singleRepo, message.repository.fullName]);

  let written = [];
  let inserted = false;
  if (existing.rows.length) {
    for (const row of existing.rows) {
      const res = await client.query(UPDATE_SQL, [row.id, ...values]);
      written.push(...res.rows.map(r => r.id));
    }
    if (!written.length) return { written, skipped: 'stale', inserted, jira: null };
  } else {
    const res = await client.query(INSERT_SQL, [projectId, pr.number, ...values]);
    written = res.rows.map(r => r.id);
    inserted = true;
  }

  const reviewers = new Set(pr.requestedReviewers);
  if (message.review?.reviewer) reviewers.add(message.review.reviewer);
  for (const prId of written) {
    for (const name of reviewers) {
      await client.query(REVIEWER_SQL, [projectId, prId, name]);
    }
  }
  const jira = await linkJiraWorkItem(client, { repo, pr, prIds: written });
  return { written, skipped: null, inserted, jira };
}

module.exports = { writePullRequest, statusCandidate, buildValues };
