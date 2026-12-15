CREATE TABLE quote_reservations (
  object_key text PRIMARY KEY,
  bytes integer NOT NULL CHECK (bytes > 0)
);
