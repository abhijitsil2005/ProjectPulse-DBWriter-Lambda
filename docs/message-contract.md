# Message contract, version 1

Every message on the GitHub sync queues is one JSON object. The ingest
Lambda (GitHub webhooks) and the sweep Lambda (hourly catch-up and new-repo
backfill) produce them; this processor is the only reader. `src/contract.js`
checks each one before any database work and drops unknown fields.

Producers put in only what ProjectPulse stores. Never a token, never
GitHub's full webhook payload.

## Common fields

| Field | Type | Notes |
| --- | --- | --- |
| `version` | `1` | |
| `type` | `pull_request`, `installation`, `installation_repositories` | |
| `source` | `webhook`, `sweep`, `backfill` | |
| `deliveryId` | string, optional | GitHub's `X-GitHub-Delivery`, for tracing |
| `installationId` | integer | The GitHub App installation the event came through |

The company is never in the message. The processor looks it up from
`installationId` in `github_installations`, which only the ProjectPulse app
writes, after GitHub confirms the company admin can see that installation.

## `pull_request`

Sent for GitHub's `pull_request` and `pull_request_review` events, and by
the sweep for each pull request it reads.

```json
{
  "version": 1,
  "type": "pull_request",
  "source": "webhook",
  "deliveryId": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
  "installationId": 12345678,
  "repository": { "id": 987654, "fullName": "acme-org/web" },
  "pullRequest": {
    "id": 1122334455,
    "number": 42,
    "title": "Add login",
    "body": "Adds login (cut to 64 KB)",
    "state": "open",
    "draft": false,
    "merged": false,
    "createdAt": "2026-12-01T10:00:00Z",
    "updatedAt": "2026-12-02T10:00:00Z",
    "mergedAt": null,
    "closedAt": null,
    "headRef": "feature/login",
    "baseRef": "main",
    "headSha": "abc123",
    "htmlUrl": "https://github.com/acme-org/web/pull/42",
    "author": "dev1",
    "labels": ["feature"],
    "requestedReviewers": ["rev1"]
  },
  "review": { "reviewer": "rev2", "state": "approved", "submittedAt": "2026-12-03T09:00:00Z" }
}
```

`review` is only on `pull_request_review` events. `updatedAt` decides which
version wins: the processor never replaces a newer stored update with an
older one, so order and repeats don't matter.

## `installation`

`action` is GitHub's: `created`, `deleted`, `suspend`, `unsuspend`,
`new_permissions_accepted`. The processor acts on `deleted`, `suspend` and
`unsuspend`, and only for an installation a company has linked.

```json
{ "version": 1, "type": "installation", "source": "webhook", "installationId": 12345678, "action": "deleted" }
```

## `installation_repositories`

```json
{
  "version": 1, "type": "installation_repositories", "source": "webhook", "installationId": 12345678,
  "added": [{ "id": 987654, "fullName": "acme-org/web" }],
  "removed": [{ "id": 111222, "fullName": "acme-org/old" }]
}
```

## Jira messages

Made by the ingest Lambda from calls the Agiteq ProjectPulse Jira app (a
Forge app) sends, after it checks the Forge Invocation Token Atlassian
signs. The sweep makes `jira_issue` messages from its catch-up search.

`installationId` here is Forge's installation id
(`ari:cloud:ecosystem::installation/<uuid>`), taken from the signed token,
never from a request body. The processor finds the company from it in
`jira_connections`.

### `jira_issue`

```json
{
  "version": 1, "type": "jira_issue", "source": "webhook",
  "installationId": "ari:cloud:ecosystem::installation/11111111-2222-3333-4444-555555555555",
  "cloudId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  "issue": {
    "id": "10042", "key": "PAY-123", "projectKey": "PAY",
    "summary": "Card PIN reset", "issueType": "Story",
    "statusName": "In Review", "statusCategory": "indeterminate",
    "parentKey": null, "updatedAt": "2026-12-31T10:00:00Z", "deleted": false
  }
}
```

Only the key, summary, type, status, parent and updated time travel. Never
a token, a description, a comment or an attachment. For a deleted issue,
`deleted` is true and only `id` and `key` are needed.

The issue is written only if a Company Admin linked its Jira project to a
ProjectPulse project (`jira_project_links`). Types: Story becomes a User
Story, Bug a Bug, Task and Sub-task a Task; Epics and other types are
skipped. `updatedAt` decides which version wins, as for pull requests.

### `jira_link`

```json
{
  "version": 1, "type": "jira_link", "source": "webhook",
  "installationId": "ari:cloud:ecosystem::installation/...", "cloudId": "...",
  "siteUrl": "https://acme.atlassian.net",
  "codeHash": "<sha-256 hex of the normalized one-time code>"
}
```

The code a Jira admin pasted is hashed by the ingest; only the hash travels.
The processor joins the site to the company that made the code, if the code
is unused and under 15 minutes old, and the site isn't already linked to
another company.

### `jira_uninstall`

```json
{ "version": 1, "type": "jira_uninstall", "source": "webhook", "installationId": "ari:cloud:ecosystem::installation/..." }
```
