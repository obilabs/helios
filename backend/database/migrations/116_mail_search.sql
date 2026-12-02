-- 116_mail_search.sql
--
-- Mail Search (D-083, D-050): an admin names a message (sender, subject or
-- message ID), Helios finds its copies in every mailbox, and the admin moves
-- chosen copies to Trash or back. Each search is a recorded job; only the copies
-- a job found can be moved, so nothing outside a reviewed search is touched.
--
--   mail_search_jobs     one row per search: who ran it, what was asked, the
--                        Gmail query Helios built, and how it went.
--   mail_search_matches  one row per copy found: the mailbox, Gmail's id for
--                        the copy, and the sender, subject and date headers.
--                        Never the message body. The state records what was
--                        done to the copy (found, trashed, restored); a failed
--                        move keeps the state and records last_error.
--
-- Every search, removal and restore is also written to security_audit_logs
-- before it happens (D-072 tier 1); these tables are the working record the
-- screen reads, the audit log is the evidence.
--
-- Additive only: two new tables and their indexes. Idempotent.

CREATE TABLE IF NOT EXISTS mail_search_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    created_by UUID,
    created_by_email VARCHAR(320),
    search_by VARCHAR(20) NOT NULL,
    search_value TEXT NOT NULL,
    date_from DATE,
    date_to DATE,
    gmail_query TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'running',
    mailboxes_searched INTEGER NOT NULL DEFAULT 0,
    mailboxes_failed INTEGER NOT NULL DEFAULT 0,
    match_count INTEGER NOT NULL DEFAULT 0,
    -- True when a mailbox held more copies than Helios lists for one search.
    truncated BOOLEAN NOT NULL DEFAULT FALSE,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    CONSTRAINT mail_search_jobs_search_by_chk CHECK (search_by IN ('sender','subject','messageId')),
    CONSTRAINT mail_search_jobs_status_chk CHECK (status IN ('running','completed','partial','failed'))
);

CREATE INDEX IF NOT EXISTS idx_mail_search_jobs_org_created
    ON mail_search_jobs (organization_id, created_at DESC);

COMMENT ON TABLE mail_search_jobs IS
  'Mail Search jobs (D-083): who searched for which message, and the outcome. Message bodies are never stored.';

CREATE TABLE IF NOT EXISTS mail_search_matches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES mail_search_jobs(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    mailbox VARCHAR(320) NOT NULL,
    gmail_message_id VARCHAR(64) NOT NULL,
    rfc822_message_id TEXT,
    sender TEXT,
    subject TEXT,
    message_date TEXT,
    state VARCHAR(20) NOT NULL DEFAULT 'found',
    last_error TEXT,
    trashed_at TIMESTAMPTZ,
    trashed_by UUID,
    restored_at TIMESTAMPTZ,
    restored_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT mail_search_matches_state_chk CHECK (state IN ('found','trashed','restored')),
    CONSTRAINT mail_search_matches_unique UNIQUE (job_id, mailbox, gmail_message_id)
);

CREATE INDEX IF NOT EXISTS idx_mail_search_matches_job
    ON mail_search_matches (job_id);

COMMENT ON TABLE mail_search_matches IS
  'Copies of a message a Mail Search job found, one per mailbox, and what was done to each. Headers only, never the body.';
