CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  po_authority text NOT NULL DEFAULT 'assent' CHECK (po_authority IN ('assent','external')),
  finance_reviewer uuid,
  finance_categories text[] NOT NULL DEFAULT '{}',
  finance_thresholds jsonb NOT NULL DEFAULT '{}',
  department_reviewers jsonb NOT NULL DEFAULT '{}',
  next_po integer NOT NULL DEFAULT 1 CHECK (next_po > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE members (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  user_id text NOT NULL,
  email text NOT NULL,
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('employee','manager','finance','admin')),
  active boolean NOT NULL DEFAULT true,
  joined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id,user_id),
  UNIQUE (workspace_id,email)
);
--> statement-breakpoint
CREATE TABLE invites (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('employee','manager','finance','admin')),
  token_hash text NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES members(id),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX invite_workspace ON invites (workspace_id,created_at DESC);
--> statement-breakpoint
CREATE TABLE requests (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  requester_id uuid NOT NULL REFERENCES members(id),
  submit_key uuid NOT NULL,
  current_revision integer NOT NULL CHECK (current_revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id,requester_id,submit_key)
);
--> statement-breakpoint
CREATE INDEX request_workspace ON requests (workspace_id,updated_at DESC);
--> statement-breakpoint
CREATE TABLE request_revisions (
  request_id uuid NOT NULL REFERENCES requests(id),
  revision integer NOT NULL CHECK (revision > 0),
  title text NOT NULL,
  vendor text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL,
  department text NOT NULL,
  category text NOT NULL,
  reason text NOT NULL,
  quote_key text,
  quote_name text,
  quote_type text,
  reviewer_id uuid NOT NULL REFERENCES members(id),
  route_reason text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id,revision),
  CHECK (num_nonnulls(quote_key,quote_name,quote_type) IN (0,3))
);
--> statement-breakpoint
CREATE TABLE decisions (
  request_id uuid NOT NULL,
  revision integer NOT NULL,
  actor_id uuid NOT NULL REFERENCES members(id),
  actor_name text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('approved','rejected')),
  reason text,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id,revision),
  FOREIGN KEY (request_id,revision) REFERENCES request_revisions(request_id,revision),
  CHECK (outcome <> 'rejected' OR coalesce(length(reason),0) > 0)
);
--> statement-breakpoint
CREATE TABLE purchase_orders (
  request_id uuid PRIMARY KEY,
  revision integer NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  number integer NOT NULL CHECK (number > 0),
  buyer_name text NOT NULL,
  issuer_id uuid NOT NULL REFERENCES members(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (request_id,revision) REFERENCES decisions(request_id,revision),
  UNIQUE (workspace_id,number)
);
--> statement-breakpoint
CREATE TABLE outbox (
  id uuid PRIMARY KEY,
  workspace_id uuid REFERENCES workspaces(id),
  kind text NOT NULL CHECK (kind IN ('invite','review','verify','reset')),
  dedupe_key text NOT NULL UNIQUE,
  recipient text NOT NULL,
  payload jsonb,
  related_id uuid,
  related_revision integer,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','accepted','retry','failed','unknown','obsolete')),
  attempts integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  touched_at timestamptz NOT NULL DEFAULT now(),
  message_id text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX mail_due ON outbox (status,next_at);
--> statement-breakpoint
CREATE TABLE auth_limits (
  key text PRIMARY KEY,
  window_start timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL,
  email text NOT NULL,
  auth_time integer NOT NULL,
  expires_at timestamptz NOT NULL
);
