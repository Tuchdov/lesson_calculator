-- 005 marked a cancelled request's conflicting process reviewed with the
-- request's resolution, but that resolution covered its primary link only.
UPDATE payment_request_results SET evidence=NULL,reviewed_by=NULL,reviewed_at=NULL
WHERE id IN (
  SELECT x.id FROM payment_request_results x JOIN payment_requests r ON r.id=x.request_id
  WHERE r.state='cancelled' AND r.conflict_result IS NOT NULL AND x.evidence IS r.resolution
    AND x.process_id=json_extract(r.conflict_result,'$.processId')
    AND x.process_token=json_extract(r.conflict_result,'$.processToken')
    AND NOT (x.process_id IS r.process_id AND x.process_token IS r.process_token)
);
-- Surface every closed request with an unreviewed Grow process, as a new
-- unexpected result would at runtime.
UPDATE payment_requests SET state='needs_review',holds_slot=0,review_reason='Unexpected Grow link result. Review each process in Grow.'
WHERE state IN ('cancelled','completed')
  AND id IN (SELECT request_id FROM payment_request_results WHERE reviewed_at IS NULL);
UPDATE students SET hold='Conflicting link results — review in Grow.'
WHERE (hold IS NULL OR hold LIKE 'Historical payment link%')
  AND id IN (SELECT student_id FROM payment_requests WHERE state='needs_review');
