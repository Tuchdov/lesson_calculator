ALTER TABLE invoice_choices ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
CREATE TABLE invoice_choice_operations (
  owner_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  input TEXT NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY(owner_id, operation_id)
);

CREATE TABLE invoice_choice_conflicts (
  id INTEGER PRIMARY KEY,
  owner_id TEXT NOT NULL,
  month TEXT NOT NULL,
  kind TEXT NOT NULL,
  choice_key TEXT NOT NULL,
  proposed_value TEXT NOT NULL,
  source_id TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE(owner_id, source_id)
);
