CREATE TABLE account_enrollments (
  user_id text PRIMARY KEY,
  email text NOT NULL,
  code_hash text UNIQUE,
  code_expires_at timestamptz,
  proof_kind text CHECK (proof_kind IN ('verify','reset')),
  completed_at timestamptz
);
--> statement-breakpoint
CREATE INDEX account_enrollments_pending_email ON account_enrollments (email) WHERE completed_at IS NULL;
