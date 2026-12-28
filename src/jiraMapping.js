// Finds a Jira issue key (like PAY-123) in a pull request's title, branch or
// description. A copy of extractJiraKey from the ProjectPulse app
// (services/jiraMapping.js), so a PR that arrives through the GitHub sync is
// matched by exactly the same rule as one created in the app. Keep the two
// in step.

// Bounded quantifiers only (no nested or overlapping repetition), so this
// can't backtrack badly on attacker-influenced PR titles, branches or bodies.
const DEFAULT_JIRA_KEY_REGEX = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/g;

// Custom patterns come from repos.jira_key_pattern (entered by a project
// admin). The text they run against is capped, so a slow pattern has little
// to work on.
const MAX_SCAN_LENGTH = 500;

// Checks title, then branch, then body: the title is what a person wrote on
// purpose, the branch is often set by a naming rule. Returns the first key
// that matches `pattern` and belongs to one of `allowedProjectKeys` (when
// any are given), as { key, source }, or null.
function extractJiraKey({ title, branch, body, allowedProjectKeys = [], pattern } = {}) {
  const allowed = new Set((allowedProjectKeys || []).map(k => String(k).trim().toUpperCase()).filter(Boolean));
  const sources = [['title', title], ['branch', branch], ['body', body]];

  for (const [source, text] of sources) {
    if (!text) continue;
    const scoped = String(text).slice(0, MAX_SCAN_LENGTH);
    const re = pattern ? new RegExp(pattern, 'g') : new RegExp(DEFAULT_JIRA_KEY_REGEX.source, 'g');
    let match;
    while ((match = re.exec(scoped)) !== null) {
      const key = match[0].toUpperCase();
      const projectKey = key.slice(0, key.lastIndexOf('-'));
      if (!allowed.size || allowed.has(projectKey)) {
        return { key, source };
      }
      // Guard against a zero-width match looping forever.
      if (match.index === re.lastIndex) re.lastIndex++;
    }
  }
  return null;
}

module.exports = { extractJiraKey, DEFAULT_JIRA_KEY_REGEX };
