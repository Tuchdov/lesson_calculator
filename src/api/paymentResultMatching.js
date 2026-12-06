import { query } from './db.js'

export function requestsForProcess(tx, environment, merchant, processId) {
  return query(tx, `SELECT DISTINCT r.id, r.student_id FROM payment_request_results p
    JOIN payment_requests r ON r.id=p.request_id
    WHERE r.provider='grow' AND r.environment=? AND r.merchant=? AND p.process_id=?`, [environment, merchant, processId])
}
