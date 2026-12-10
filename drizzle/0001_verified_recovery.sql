ALTER TABLE outbox ADD COLUMN verified_recovery boolean NOT NULL DEFAULT false;
