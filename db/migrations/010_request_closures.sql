-- Additional closures can concern already-reviewed processes, so there is no
-- unreviewed result row in which to retain their evidence or replay identity.
CREATE TABLE payment_request_closures (
  request_id TEXT NOT NULL REFERENCES payment_requests(id),
  revision INTEGER NOT NULL,
  evidence TEXT NOT NULL,
  reviewed_by TEXT NOT NULL,
  reviewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(request_id, revision)
);
