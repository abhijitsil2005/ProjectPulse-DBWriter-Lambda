// Jira messages on the sync queues (contract version 1). The ingest Lambda
// makes them from calls the Agiteq ProjectPulse Jira app (a Forge app)
// sends, after checking Atlassian's signed token; the sweep makes
// jira_issue messages from its catch-up search. docs/message-contract.md
// describes them in words.
//
// The installation id comes from the token Atlassian signs, never from a
// request body, and decides the company. Only the fields ProjectPulse keeps
// travel: key, summary, type, status, parent and updated time. Never a
// token, a description, a comment or an attachment.

const INSTALLATION_RE = /^ari:cloud:ecosystem::installation\/[0-9a-f-]{36}$/;
const CLOUD_ID_RE = /^[0-9a-f-]{36}$/;
const ISSUE_ID_RE = /^\d{1,20}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,49}-\d{1,10}$/;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,49}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const SITE_URL_RE = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.(?:atlassian\.net|jira\.com)$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const STATUS_CATEGORIES = new Set(['new', 'indeterminate', 'done']);

module.exports = function makeJiraParsers(fail) {
  function installation(value) {
    if (typeof value !== 'string' || !INSTALLATION_RE.test(value)) fail('installationId must be a Forge installation id');
    return value;
  }

  function cloudId(value) {
    if (typeof value !== 'string' || !CLOUD_ID_RE.test(value)) fail('cloudId must be an Atlassian cloud id');
    return value;
  }

  function text(value, name, max) {
    if (value == null) return null;
    if (typeof value !== 'string') fail(`${name} must be a string`);
    return value.length > max ? value.slice(0, max) : value;
  }

  function issue(value) {
    if (!value || typeof value !== 'object') fail('issue is required');
    if (typeof value.id !== 'string' || !ISSUE_ID_RE.test(value.id)) fail('issue.id must be a Jira issue id');
    if (typeof value.key !== 'string' || !ISSUE_KEY_RE.test(value.key)) fail('issue.key must be a Jira issue key');
    const projectKey = value.key.slice(0, value.key.lastIndexOf('-'));
    if (value.projectKey != null && value.projectKey !== projectKey) fail('issue.projectKey must match issue.key');
    if (!PROJECT_KEY_RE.test(projectKey)) fail('issue.key has no project key');
    const deleted = Boolean(value.deleted);
    if (value.updatedAt != null && (typeof value.updatedAt !== 'string' || !ISO_RE.test(value.updatedAt))) {
      fail('issue.updatedAt must be an ISO-8601 UTC time');
    }
    if (!deleted && value.updatedAt == null) fail('issue.updatedAt is required');
    const category = value.statusCategory == null ? null : String(value.statusCategory);
    if (category != null && !STATUS_CATEGORIES.has(category)) fail('issue.statusCategory must be new, indeterminate or done');
    let parentKey = null;
    if (value.parentKey != null) {
      if (typeof value.parentKey !== 'string' || !ISSUE_KEY_RE.test(value.parentKey)) fail('issue.parentKey must be a Jira issue key');
      parentKey = value.parentKey;
    }
    return {
      id: value.id,
      key: value.key,
      projectKey,
      summary: text(value.summary, 'issue.summary', 1024),
      issueType: text(value.issueType, 'issue.issueType', 100),
      statusName: text(value.statusName, 'issue.statusName', 100),
      statusCategory: category,
      parentKey,
      updatedAt: value.updatedAt || null,
      deleted,
    };
  }

  function parseJira(raw, base) {
    const common = {
      version: base.version,
      type: raw.type,
      source: base.source,
      deliveryId: base.deliveryId,
      installationId: installation(raw.installationId),
    };
    if (raw.type === 'jira_issue') {
      return { ...common, cloudId: cloudId(raw.cloudId), issue: issue(raw.issue) };
    }
    if (raw.type === 'jira_link') {
      if (typeof raw.codeHash !== 'string' || !HASH_RE.test(raw.codeHash)) fail('codeHash must be a SHA-256 hex digest');
      let siteUrl = null;
      if (raw.siteUrl != null) {
        if (typeof raw.siteUrl !== 'string' || !SITE_URL_RE.test(raw.siteUrl)) fail('siteUrl must be a Jira Cloud site address');
        siteUrl = raw.siteUrl;
      }
      return { ...common, cloudId: cloudId(raw.cloudId), siteUrl, codeHash: raw.codeHash };
    }
    return common; // jira_uninstall
  }

  return { parseJira };
};
