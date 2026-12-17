-- ONE OS core schema: tenancy, identity, security, platform
-- Phase 2: multi-tenant architecture, RBAC, MFA, sessions, audit logs

-- ---------------------------------------------------------------------------
-- Row-level security helper. Every tenant table is filtered by the company
-- context set per transaction. Platform (cross-tenant) access and system
-- operations must be explicitly flagged inside a controlled transaction.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION oneos_tenant_check(cid uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT current_setting('app.system', true) = 'on'
      OR current_setting('app.is_platform_admin', true) = 'on'
      OR (cid IS NOT NULL
          AND cid = NULLIF(current_setting('app.current_company', true), '')::uuid)
$$;

-- ---------------------------------------------------------------------------
-- Platform
-- ---------------------------------------------------------------------------
CREATE TABLE plans (
  code text PRIMARY KEY,
  name text NOT NULL,
  price_monthly numeric(12,2) NOT NULL DEFAULT 0,
  price_yearly numeric(12,2) NOT NULL DEFAULT 0,
  max_users integer NOT NULL DEFAULT 5,
  features jsonb NOT NULL DEFAULT '[]'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  legal_name text,
  email text,
  phone text,
  address text,
  city text,
  country text,
  timezone text NOT NULL DEFAULT 'UTC',
  currency text NOT NULL DEFAULT 'USD',
  industry text,
  plan_code text NOT NULL DEFAULT 'starter' REFERENCES plans(code),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('trial','active','suspended','cancelled')),
  trial_ends_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  email text NOT NULL,
  password_hash text NOT NULL,
  full_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('platform_owner','super_admin','company_owner','company_admin','manager','accountant','hr','employee')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','invited','suspended')),
  phone text,
  job_title text,
  mfa_enabled boolean NOT NULL DEFAULT false,
  mfa_secret text,
  mfa_pending_secret text,
  mfa_recovery_codes text[] NOT NULL DEFAULT '{}',
  last_login_at timestamptz,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  password_changed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_idx ON users (lower(email));
CREATE INDEX users_company_idx ON users (company_id);

CREATE TABLE user_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  ip text,
  user_agent text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_sessions_user_idx ON user_sessions (user_id);

CREATE TABLE mfa_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL DEFAULT 'login' CHECK (purpose IN ('login','setup')),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE role_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role text NOT NULL,
  permission text NOT NULL,
  allowed boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, role, permission)
);

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  user_email text,
  action text NOT NULL,
  entity text,
  entity_id text,
  summary text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_company_idx ON audit_logs (company_id, created_at DESC);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL DEFAULT 'info',
  title text NOT NULL,
  body text,
  link text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_company_idx ON notifications (company_id, created_at DESC);

CREATE TABLE company_settings (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  key text NOT NULL,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, key)
);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES plans(code),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('trialing','active','past_due','cancelled')),
  billing_cycle text NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly','yearly')),
  seats integer NOT NULL DEFAULT 5,
  amount numeric(12,2) NOT NULL DEFAULT 0,
  started_at date NOT NULL DEFAULT CURRENT_DATE,
  current_period_end date,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_company_idx ON subscriptions (company_id);

-- ---------------------------------------------------------------------------
-- Automation, documents, AI, backups
-- ---------------------------------------------------------------------------
CREATE TABLE workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  trigger_event text NOT NULL,
  conditions jsonb NOT NULL DEFAULT '[]'::jsonb,
  actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  run_count integer NOT NULL DEFAULT 0,
  last_run_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workflow_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  workflow_id uuid NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  trigger_event text NOT NULL,
  entity text,
  entity_id text,
  status text NOT NULL CHECK (status IN ('success','failed','skipped')),
  log jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'general',
  mime_type text,
  size_bytes bigint NOT NULL DEFAULT 0,
  storage_key text,
  entity_type text,
  entity_id text,
  tags text[] NOT NULL DEFAULT '{}',
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  filename text NOT NULL,
  size_bytes bigint NOT NULL DEFAULT 0,
  checksum text,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('pending','completed','failed','restored')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Row-level security on core tenant tables
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users','user_sessions','role_permissions','audit_logs',
    'notifications','company_settings','subscriptions','workflows','workflow_runs',
    'documents','backups','ai_conversations','ai_messages'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (oneos_tenant_check(company_id)) WITH CHECK (oneos_tenant_check(company_id))',
      t
    );
  END LOOP;
END $$;

-- Companies are keyed by id rather than company_id.
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON companies;
CREATE POLICY tenant_isolation ON companies
  USING (
    id::text = COALESCE(NULLIF(current_setting('app.current_company', true), ''), '00000000-0000-0000-0000-000000000000')
    OR current_setting('app.is_platform_admin', true) = 'on'
    OR current_setting('app.system', true) = 'on'
  )
  WITH CHECK (
    id::text = COALESCE(NULLIF(current_setting('app.current_company', true), ''), '00000000-0000-0000-0000-000000000000')
    OR current_setting('app.is_platform_admin', true) = 'on'
    OR current_setting('app.system', true) = 'on'
  );

-- MFA challenges are internal security records; scoped to the owning user.
ALTER TABLE mfa_challenges ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON mfa_challenges;
CREATE POLICY tenant_isolation ON mfa_challenges
  USING (current_setting('app.is_platform_admin', true) = 'on' OR current_setting('app.system', true) = 'on')
  WITH CHECK (current_setting('app.is_platform_admin', true) = 'on' OR current_setting('app.system', true) = 'on');

-- Plans are public catalogue data (no tenant data).
ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plans_read ON plans;
CREATE POLICY plans_read ON plans FOR SELECT USING (true);
DROP POLICY IF EXISTS plans_admin ON plans;
CREATE POLICY plans_admin ON plans USING (current_setting('app.is_platform_admin', true) = 'on' OR current_setting('app.system', true) = 'on')
  WITH CHECK (current_setting('app.is_platform_admin', true) = 'on' OR current_setting('app.system', true) = 'on');

-- ---------------------------------------------------------------------------
-- Restricted application role: RLS is enforced for connections that switch
-- into this role (the application does so on every pooled connection).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oneos_app') THEN
    CREATE ROLE oneos_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  BEGIN
    GRANT oneos_app TO CURRENT_USER;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'oneos_app membership not granted: %', SQLERRM;
  END;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'oneos_app role not created (insufficient privilege)';
END $$;

DO $$
BEGIN
  GRANT USAGE ON SCHEMA public TO oneos_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO oneos_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO oneos_app;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'grants skipped: %', SQLERRM;
END $$;
