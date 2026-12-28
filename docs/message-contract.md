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
