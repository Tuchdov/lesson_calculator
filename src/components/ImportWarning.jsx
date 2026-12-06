import { useState } from 'react'

/**
 * The notice for browser-stored historical links the server can never
 * import, with the Dismiss that removes them (useBilling).
 * @param {object} props billing (useBilling).
 * @returns {import('react').ReactNode} The notice, or nothing.
 */
export function ImportWarning({ billing }) {
  const [error, setError] = useState(null)
  if (!billing.importWarning) return null
  const dismiss = () => billing.dismissImportWarning().then(() => setError(null), err => setError(err.message))
  return <>
    <p role="status">{billing.importWarning} <button type="button" onClick={dismiss}>Dismiss</button></p>
    {error && <p role="alert">{error}</p>}
  </>
}
