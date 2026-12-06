import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { billingRequest } from '../lib/billingClient.js'
import { loadLegacyPaymentLinks, pruneImportedPaymentLinks, removeUnimportableLinks } from '../lib/payments.js'
import { sha256Hex } from '../lib/userSettings.js'
import { normalizeAlias, toAgorot } from '../lib/billing.js'

/**
 * A browser-saved historical link as an importLegacy entry. The server
 * skips any it can't store, so only the amount conversion happens here.
 * @param {string} key `{month}:{student}`.
 * @param {*} entry The stored {link, amount}.
 * @returns {object} The import entry (amountAgorot null when unreadable).
 */
function importEntry(key, entry) {
  let amountAgorot = null
  try { amountAgorot = toAgorot(entry?.amount) } catch { /* the server skips it */ }
  return { month: key.slice(0, 7), student: key.slice(8), link: entry?.link, amountAgorot }
}

/**
 * The billing ledger for the signed-in account and month. Imports the
 * browser's older saved links once per account before the first read, refreshes
 * on focus, and ignores answers for an earlier account or month.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {string} month Month key.
 * @returns {object} data, loading, error, importError, importUnconfirmed
 *   (historical links may lack a server hold, so no new link may be
 *   prepared), importWarning and dismissImportWarning (stored links the
 *   server can never import), refresh and action(name, input).
 */
export function useBilling(getAccessToken, owner, month) {
  const [state, setState] = useState({ data: null, loading: true, error: null })
  const scope = useRef(null)
  const sequence = useRef(0)
  const importedOwner = useRef(null)
  // Links the server skipped stay unimported, so their warning lasts until the
  // teacher dismisses it, not just the refresh that imported the rest.
  const [skippedLinks, setSkippedLinks] = useState(null)
  const controllers = useRef(new Set())
  const refresh = useCallback(async () => {
    const context = scope.current
    if (context?.owner !== owner || context?.month !== month || context?.refresh !== refresh) return null
    const request = ++sequence.current
    const controller = new AbortController()
    controllers.current.add(controller)
    const active = () => scope.current === context && !controller.signal.aborted
    const options = { owner, signal: controller.signal }
    setState(previous => ({ ...previous, loading: true, error: null }))
    // This attempt's import outcome, kept apart from the month read's error.
    let importError = null
    let importUnconfirmed = false
    try {
      if (!owner) throw new Error('Sign in to load Billing.')
      if (importedOwner.current !== owner) {
        let old = null
        try {
          old = await loadLegacyPaymentLinks(owner)
        } catch {
          // Blocked or corrupt storage stays unreadable on every retry, so it
          // can't hold collection; the teacher checks older links in Grow.
          importError = 'This browser’s historical links could not be read. Check any older payment links in Grow.'
        }
        if (old) {
          try {
            if (!active()) return null
            const stored = Object.entries(old)
            const imported = {}
            const skipped = {}
            for (let offset = 0; offset < stored.length; offset += 100) {
              const pairs = stored.slice(offset, offset + 100)
              const batch = pairs.map(([key, entry]) => importEntry(key, entry))
              const ids = await Promise.all(batch.map(e => sha256Hex(JSON.stringify([owner, normalizeAlias(e.student), e.month, e.link, e.amountAgorot]))))
              if (!active()) return null
              const result = await billingRequest(getAccessToken, '/api/billing', { action: 'importLegacy', month, entries: batch }, options)
              // Entries the server can never store are skipped: they warn
              // instead of holding collection, like unreadable storage.
              const skips = new Set(Array.isArray(result?.skipped) ? result.skipped : [])
              if (result?.imported !== ids.length - skips.size || !Array.isArray(result.entryIds)
                || result.entryIds.length !== ids.length || !ids.every((id, index) => result.entryIds[index] === (skips.has(index) ? null : id))) {
                throw new Error('The server did not acknowledge these historical links.')
              }
              pairs.forEach(([key, entry], index) => { (skips.has(index) ? skipped : imported)[key] = entry })
            }
            if (!active()) return null
            importedOwner.current = owner
            setSkippedLinks(Object.keys(skipped).length ? { owner, links: skipped } : null)
            if (Object.keys(imported).length) await pruneImportedPaymentLinks(owner, imported)
          } catch {
            importUnconfirmed = importedOwner.current !== owner
            importError = importUnconfirmed
              ? 'Historical link import is unconfirmed. Keep this browser’s records and retry.'
              : 'Historical links are saved in Billing. The browser copy could not be cleared.'
          }
        }
      }
      if (!active()) return null
      const data = await billingRequest(getAccessToken, `/api/billing?month=${encodeURIComponent(month)}`, undefined, options)
      if (data?.month !== month || !Array.isArray(data.students)) throw new Error('Billing returned an unreadable month.')
      if (active() && request === sequence.current) setState({ data, owner, month, loading: false, error: null, importError, importUnconfirmed })
      return active() ? data : null
    } catch (err) {
      if (active() && request === sequence.current) setState(previous => ({ ...previous, owner, month, data: previous.owner === owner && previous.month === month ? previous.data : null, loading: false, error: err.message, importError, importUnconfirmed }))
      return null
    } finally {
      controllers.current.delete(controller)
    }
  }, [getAccessToken, owner, month])
  useLayoutEffect(() => {
    const context = { owner, month, refresh }
    scope.current = context
    const activeControllers = controllers.current
    return () => {
      scope.current = null
      for (const controller of activeControllers) controller.abort()
      activeControllers.clear()
    }
  }, [owner, month, refresh])

  useEffect(() => {
    queueMicrotask(() => { void refresh() })
    const onFocus = () => { void refresh() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const action = useCallback(async (actionName, input) => {
    const context = scope.current
    if (context?.refresh !== refresh) throw Object.assign(new Error('The account or month changed. Open the action again.'), { notSent: true })
    const controller = new AbortController()
    controllers.current.add(controller)
    try {
      const data = await billingRequest(getAccessToken, '/api/billing', { ...input, action: actionName, month }, { owner, signal: controller.signal })
      if (scope.current === context) await refresh()
      return data
    } finally { controllers.current.delete(controller) }
  }, [getAccessToken, month, owner, refresh])

  const dismissImportWarning = useCallback(async () => {
    if (skippedLinks?.owner !== owner) return
    await removeUnimportableLinks(owner, skippedLinks.links)
    setSkippedLinks(previous => previous === skippedLinks ? null : previous)
  }, [owner, skippedLinks])

  const current = state.owner === owner && state.month === month
  const skipped = skippedLinks?.owner === owner ? Object.keys(skippedLinks.links).map(key => `${key.slice(0, 7)} ${key.slice(8)}`) : []
  const importWarning = skipped.length ? `Historical links this browser could not import: ${skipped.join(', ')}. Check them in Grow, then dismiss this notice.` : null
  return { data: current ? state.data : null, loading: !current || state.loading, error: current ? state.error : null, importError: current ? state.importError : null, importUnconfirmed: current && !!state.importUnconfirmed, importWarning, dismissImportWarning, refresh, action }
}
