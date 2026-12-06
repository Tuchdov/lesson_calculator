-- The migration runner archives reviews before 008 for upgrades that have not
-- applied it. Existing installations retain all evidence still available;
-- fields erased by an earlier deployment cannot be reconstructed here.
CREATE TABLE IF NOT EXISTS payment_result_review_archive (
  result_id INTEGER PRIMARY KEY,
  request_id TEXT NOT NULL,
  evidence TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  archived_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO payment_result_review_archive(result_id,request_id,evidence,reviewed_by,reviewed_at)
SELECT id,request_id,evidence,reviewed_by,reviewed_at FROM payment_request_results
WHERE evidence IS NOT NULL OR reviewed_by IS NOT NULL OR reviewed_at IS NOT NULL;
