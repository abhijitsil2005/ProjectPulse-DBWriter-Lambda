-- Run once as the RDS master/admin user, against the projectpulse database,
-- after IAM database authentication is turned on for projectpulse-db
-- (RDS console: Modify > Database authentication > Password and IAM).
--
-- Creates pr_writer, the database user the GitHub sync processor signs in
-- as with a short-lived IAM token (no password). It gets only what the
-- processor does, and like app_user it is not a superuser and not a table
-- owner, so row-level security applies to it: each write is limited to the
-- company and project the processor has set for that message.
--
-- Safe to re-run.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pr_writer') THEN
    CREATE ROLE pr_writer LOGIN;
  END IF;
END
$$;

GRANT rds_iam TO pr_writer;
GRANT CONNECT ON DATABASE projectpulse TO pr_writer;
GRANT USAGE ON SCHEMA public TO pr_writer;

-- Which company an installation belongs to; uninstall / suspend.
GRANT SELECT, UPDATE ON github_installations TO pr_writer;
-- Which project a GitHub repo is connected to; attach / detach on install changes.
GRANT SELECT, UPDATE ON repos TO pr_writer;
-- Read by the repos row-level security policy (company -> its projects).
GRANT SELECT ON projects TO pr_writer;
-- The pull requests themselves.
GRANT SELECT, INSERT, UPDATE ON prs TO pr_writer;
GRANT SELECT ON pr_statuses TO pr_writer;
GRANT SELECT, INSERT ON pr_reviewers TO pr_writer;
-- Work items: Jira issues synced in (insert, update, soft delete by
-- deleted_at), and placeholders for Jira keys a PR names. No DELETE.
GRANT SELECT, INSERT, UPDATE ON work_items TO pr_writer;
-- The sync service's connections (created by the ProjectPulse app).
GRANT SELECT, INSERT, UPDATE ON github_connections TO pr_writer;

-- Jira sync (ProjectPulse db/add-jira-sync.sql creates these tables; that
-- script grants the same, so either order works). Skipped until they exist.
DO $$
BEGIN
  IF to_regclass('public.jira_connections') IS NOT NULL THEN
    -- Which company a Jira site belongs to; saved when a link code checks out.
    GRANT SELECT, INSERT, UPDATE ON jira_connections TO pr_writer;
    -- One-time link codes: checked and marked used. Never created here.
    GRANT SELECT, UPDATE ON jira_link_codes TO pr_writer;
    -- Which ProjectPulse project a Jira project feeds. Read only.
    GRANT SELECT ON jira_project_links TO pr_writer;
  END IF;
END
$$;
