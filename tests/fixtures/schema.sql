-- The slice of the ProjectPulse schema the processor touches, with the same
-- row-level security rules, for tests/integration.test.js. Not for
-- production: the real tables come from the ProjectPulse app and the sync
-- service's migrations.
DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;
GRANT ALL ON SCHEMA public TO public;

CREATE OR REPLACE FUNCTION current_project_id() RETURNS UUID LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.project_id', true), '')::uuid;
$$;
CREATE OR REPLACE FUNCTION current_company_id() RETURNS UUID LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.company_id', true), '')::uuid;
$$;

CREATE TABLE companies (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT);
CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), company_id UUID REFERENCES companies(id), name TEXT);
CREATE TABLE modules (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), project_id UUID REFERENCES projects(id), name TEXT);

CREATE TABLE github_installations (
  installation_id BIGINT PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  account_login TEXT NOT NULL DEFAULT 'acme',
  removed_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ
);

CREATE TABLE repos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id),
  module_id UUID REFERENCES modules(id),
  provider TEXT NOT NULL DEFAULT 'github',
  external_id TEXT,
  full_name TEXT NOT NULL,
  sync_enabled BOOLEAN NOT NULL DEFAULT true,
  installation_id BIGINT REFERENCES github_installations(installation_id),
  jira_project_keys TEXT[] NOT NULL DEFAULT '{}',
  jira_key_pattern TEXT,
  UNIQUE (provider, external_id)
);

CREATE TABLE work_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id),
  item_type TEXT NOT NULL CHECK (item_type IN ('User Story', 'Task', 'Bug')),
  external_key TEXT NOT NULL,
  title TEXT,
  status TEXT,
  parent_id UUID REFERENCES work_items(id),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'sync')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  deleted_by TEXT,
  -- Jira sync (ProjectPulse db/add-jira-sync.sql)
  external_id TEXT,
  status_category TEXT,
  external_updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_work_items_project_external_id
  ON work_items (project_id, external_id) WHERE external_id IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX work_items_project_id_external_key_active_key
  ON work_items (project_id, external_key) WHERE deleted_at IS NULL;

CREATE TABLE prs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id),
  pr_number INT NOT NULL,
  module_id UUID REFERENCES modules(id),
  title TEXT, description TEXT,
  type TEXT NOT NULL DEFAULT 'Development',
  status TEXT,
  raised_date DATE, approved_date DATE, merged_date DATE,
  dev_sprint TEXT, target_release TEXT,
  repo_id UUID REFERENCES repos(id),
  deleted_at TIMESTAMPTZ,
  github_connection_id UUID,
  gh_pr_id BIGINT, repository VARCHAR(510), github_author VARCHAR(255), github_state VARCHAR(20),
  is_draft BOOLEAN NOT NULL DEFAULT false, is_merged BOOLEAN NOT NULL DEFAULT false,
  closed_date DATE, source_branch VARCHAR(255), target_branch VARCHAR(255), github_url TEXT,
  commit_sha VARCHAR(64), labels JSONB NOT NULL DEFAULT '[]', activity_types JSONB NOT NULL DEFAULT '[]',
  github_updated_at TIMESTAMPTZ, github_synced_at TIMESTAMPTZ,
  linked_work_item_id UUID REFERENCES work_items(id)
);

CREATE TABLE pr_statuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  deleted_at TIMESTAMPTZ
);

CREATE TABLE pr_reviewers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id),
  pr_id UUID NOT NULL REFERENCES prs(id),
  reviewer_name TEXT NOT NULL,
  UNIQUE (pr_id, reviewer_name)
);

CREATE TABLE github_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id),
  github_owner VARCHAR(255) NOT NULL,
  github_repo VARCHAR(255) NOT NULL,
  github_token TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, github_owner, github_repo)
);

CREATE TABLE jira_connections (
  installation_id TEXT PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  cloud_id TEXT NOT NULL,
  site_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at TIMESTAMPTZ
);
CREATE TABLE jira_link_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  code_hash TEXT NOT NULL UNIQUE,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  used_by_installation TEXT
);
CREATE TABLE jira_project_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  installation_id TEXT NOT NULL REFERENCES jira_connections(installation_id),
  jira_project_key TEXT NOT NULL,
  project_id UUID NOT NULL REFERENCES projects(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, jira_project_key)
);

ALTER TABLE prs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pr_statuses ENABLE ROW LEVEL SECURITY;
ALTER TABLE pr_reviewers ENABLE ROW LEVEL SECURITY;
ALTER TABLE repos ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_work_items ON work_items
  USING (project_id = current_project_id() AND deleted_at IS NULL)
  WITH CHECK (project_id = current_project_id());
CREATE POLICY rls_prs ON prs USING (project_id = current_project_id());
CREATE POLICY rls_pr_statuses ON pr_statuses USING (project_id = current_project_id());
CREATE POLICY rls_pr_reviewers ON pr_reviewers USING (project_id = current_project_id());
CREATE POLICY rls_repos_by_project ON repos USING (project_id = current_project_id());
CREATE POLICY rls_repos_by_company ON repos USING (
  project_id IN (SELECT id FROM projects WHERE company_id = current_company_id())
);

-- Same as ProjectPulse db/add-soft-delete.sql (work_items only here).
CREATE OR REPLACE FUNCTION soft_delete_project_scoped(p_table TEXT, p_id UUID, p_deleted_by TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $BODY$
DECLARE affected INT;
BEGIN
  IF p_table NOT IN ('work_items') THEN RAISE EXCEPTION 'not soft-deletable: %', p_table; END IF;
  EXECUTE format('UPDATE %I SET deleted_at = now(), deleted_by = $1
                  WHERE id = $2 AND project_id = current_project_id() AND deleted_at IS NULL', p_table)
    USING p_deleted_by, p_id;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected > 0;
END;
$BODY$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pr_writer') THEN CREATE ROLE pr_writer LOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA public TO pr_writer;
GRANT SELECT, UPDATE ON github_installations TO pr_writer;
GRANT SELECT, UPDATE ON repos TO pr_writer;
GRANT SELECT ON projects TO pr_writer;
GRANT SELECT, INSERT, UPDATE ON prs TO pr_writer;
GRANT SELECT ON pr_statuses TO pr_writer;
GRANT SELECT, INSERT ON pr_reviewers TO pr_writer;
GRANT SELECT, INSERT, UPDATE ON github_connections TO pr_writer;
GRANT SELECT, INSERT, UPDATE ON work_items TO pr_writer;
GRANT SELECT, INSERT, UPDATE ON jira_connections TO pr_writer;
GRANT SELECT, UPDATE ON jira_link_codes TO pr_writer;
GRANT SELECT ON jira_project_links TO pr_writer;
