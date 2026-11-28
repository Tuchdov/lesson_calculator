/**
 * Carries an HTTP status and a retryable flag through to the thin Vercel
 * adapter, so the UI can tell "sign in again" apart from "try again".
 */
export class ServiceError extends Error {
  constructor(status, message, { retryable = false } = {}) {
    super(message)
    this.status = status
    this.retryable = retryable
  }
}
