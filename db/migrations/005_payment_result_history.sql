CREATE TABLE payment_request_results (
  id INTEGER PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES payment_requests(id),
  process_id TEXT NOT NULL,
  process_token TEXT NOT NULL,
  url TEXT NOT NULL,
  amount_agorot INTEGER NOT NULL,
  evidence TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  UNIQUE(request_id, process_id, process_token, url, amount_agorot)
);
CREATE INDEX request_results_by_process ON payment_request_results(process_id, request_id);

INSERT INTO payment_request_results(request_id,process_id,process_token,url,amount_agorot,evidence,reviewed_by,reviewed_at)
SELECT id,process_id,process_token,url,amount_agorot,
  CASE WHEN state IN ('cancelled','completed') THEN resolution END,
  CASE WHEN state IN ('cancelled','completed') AND resolution IS NOT NULL THEN owner_id END,
  CASE WHEN state IN ('cancelled','completed') AND resolution IS NOT NULL THEN CURRENT_TIMESTAMP END
FROM payment_requests WHERE process_id IS NOT NULL AND process_token IS NOT NULL AND url IS NOT NULL;

INSERT OR IGNORE INTO payment_request_results(request_id,process_id,process_token,url,amount_agorot,evidence,reviewed_by,reviewed_at)
SELECT id,json_extract(conflict_result,'$.processId'),json_extract(conflict_result,'$.processToken'),
  json_extract(conflict_result,'$.link'),json_extract(conflict_result,'$.amountAgorot'),
  CASE WHEN state='cancelled' THEN resolution END,
  CASE WHEN state='cancelled' AND resolution IS NOT NULL THEN owner_id END,
  CASE WHEN state='cancelled' AND resolution IS NOT NULL THEN CURRENT_TIMESTAMP END
FROM payment_requests WHERE conflict_result IS NOT NULL;

ALTER TABLE payment_requests ADD COLUMN pre_dispatch_retry INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payment_requests ADD COLUMN review_reason TEXT;
