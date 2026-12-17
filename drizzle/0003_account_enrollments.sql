CREATE TABLE account_enrollments (
  user_id text PRIMARY KEY,
  email text NOT NULL,
  completed_at timestamptz
);
--> statement-breakpoint
CREATE INDEX account_enrollments_pending_email ON account_enrollments (email) WHERE completed_at IS NULL;
--> statement-breakpoint
CREATE TABLE account_enrollment_links (
  code_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES account_enrollments (user_id),
  proof_kind text NOT NULL CHECK (proof_kind IN ('verify','reset')),
  destination_hash text NOT NULL,
  expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX account_enrollment_links_user ON account_enrollment_links (user_id);
