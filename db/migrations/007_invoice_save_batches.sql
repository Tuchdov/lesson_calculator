CREATE TABLE invoice_save_batches (
  owner_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  PRIMARY KEY(owner_id, operation_id)
);
