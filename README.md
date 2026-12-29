# Agiteq ProjectPulse GitHub sync processor

Reads GitHub events from SQS and writes pull requests into the ProjectPulse
database. It is the only part of the GitHub sync that can write to the
database, and it runs inside the database's VPC with no internet route.

```
GitHub ──webhook──▶ ingest Lambda ──▶ live queue ─┐
                                                  ├──▶ this processor ──▶ ProjectPulse database
sweep Lambda (hourly, new repos) ──▶ backfill queue ┘
```

## What it does with each message

- **Finds the company** from the installation in `github_installations`.
  An installation no company has linked, or one that's removed or
  suspended, is ignored.
- **Finds the project** from the repo connected under that company
  (`repos.installation_id` and the GitHub repo id), with the company's
  row-level security context set. A repo not connected, or with sync off,
  is ignored.
- **Writes the pull request** with the project's context set:
  - identified by repo and number, so two repos in one project don't collide
  - a newer stored update is never replaced by an older one
  - only GitHub-sourced columns change; type, sprints, release, work item
    and a module someone set stay as they are
  - requested reviewers and reviewers are added, never removed
  - an approving review sets the approved date if it's empty
- **Links the PR to its Jira work item**, for repos with Jira project keys
  set: the first allowed key in the title, branch or description (the same
  rule as the ProjectPulse app). It uses the project's work item for that
  key, or creates a placeholder Task named after the PR. A PR that already
  has a work item keeps it.
- **Installation events**: uninstall, suspend, unsuspend and repos added or
  removed on GitHub, with the same rules as the ProjectPulse app's webhook.

Each failed message is reported on its own, so the rest of the batch isn't
retried. After 5 tries a message moves to the dead-letter queue (kept 14
days), and an alarm fires.

The messages are described in [docs/message-contract.md](docs/message-contract.md).

## Setup (once)

1. Turn on IAM database authentication for `projectpulse-db`.
2. Run [db/processor-role.sql](db/processor-role.sql) as the RDS admin user.
   It creates `pr_writer` with only the grants the processor needs. It is
   safe to re-run, and needs re-running after an update that adds a grant.
3. Make a security group for the processor and allow it into the
   database's security group on port 5432.
4. Pick two private subnets in the database's VPC.

## Deploy

```
npm ci
export DB_HOST=... DB_NAME=projectpulse DB_RESOURCE_ID=db-...
export VPC_SUBNET_ID_1=subnet-... VPC_SUBNET_ID_2=subnet-... VPC_SECURITY_GROUP_ID=sg-...
export ALARM_EMAIL=...   # optional
npx serverless deploy --stage live
```

This creates the live and backfill queues, their dead-letter queues, the
processor, and the alarms. The queue URLs are exported for the ingest and
sweep Lambdas.

## Tests

```
npm test
```
