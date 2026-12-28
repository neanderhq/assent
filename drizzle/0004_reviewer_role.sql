-- Snapshot only new assignments. Historical roles cannot be inferred reliably.
ALTER TABLE request_revisions ADD COLUMN reviewer_role text
  CHECK (reviewer_role IN ('manager','finance'));
