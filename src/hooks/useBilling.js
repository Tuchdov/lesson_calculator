import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { billingRequest } from '../lib/billingClient.js'
import { loadLegacyPaymentLinks, pruneImportedPaymentLinks } from '../lib/payments.js'
import { sha256Hex } from '../lib/userSettings.js'
import { normalizeAlias, toAgorot } from '../lib/billing.js'

/**
 * The billing ledger for the signed-in account and month. Imports the
 * browser's older saved links once per account before the first read, refreshes
 * on focus, and ignores answers for an earlier account or month.
 * @param {Function} getAccessToken Supplies a valid Google access token.
 * @param {string} owner The signed-in account.
 * @param {string} month Month key.
 * @returns {object} data, loading, error, refresh and action(name, input).
 */
export function useBilling(getAccessToken, owner, month) {
  const [state, setState] = useState({ data: null, loading: true, error: null })
  const scope = useRef(null)
  const sequence = useRef(0)
  const importedOwner = useRef(null)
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
    try {
      if (!owner) throw new Error('Sign in to load Billing.')
      let importError = null
      if (importedOwner.current !== owner) {
        try {
          const old = await loadLegacyPaymentLinks(owner)
          if (!active()) return null
          const entries = Object.entries(old).map(([key, entry]) => ({ month: key.slice(0, 7), student: key.slice(8), link: entry.link, amountAgorot: toAgorot(entry.amount) }))
          for (let offset = 0; offset < entries.length; offset += 100) {
            const batch = entries.slice(offset, offset + 100)
            const ids = await Promise.all(batch.map(e => sha256Hex(JSON.stringify([owner, normalizeAlias(e.student), e.month, e.link, e.amountAgorot]))))
            if (!active()) return null
            const result = await billingRequest(getAccessToken, '/api/billing', { action: 'importLegacy', month, entries: batch }, options)
            if (result?.imported !== ids.length || !Array.isArray(result.entryIds)
              || result.entryIds.length !== ids.length || !ids.every((id, index) => id === result.entryIds[index])) {
              throw new Error('The server did not acknowledge these historical links.')
            }
          }
          if (!active()) return null
          importedOwner.current = owner
          if (entries.length) await pruneImportedPaymentLinks(owner, old)
        } catch {
          importError = importedOwner.current === owner
            ? 'Historical links are saved in Billing. The browser copy could not be cleared.'
            : 'Historical link import is unconfirmed. Keep this browser’s records and retry.'
        }
      }
      if (!active()) return null
      const data = await billingRequest(getAccessToken, `/api/billing?month=${encodeURIComponent(month)}`, undefined, options)
      if (data?.month !== month || !Array.isArray(data.students)) throw new Error('Billing returned an unreadable month.')
      if (active() && request === sequence.current) setState({ data, owner, month, loading: false, error: null, importError })
      return active() ? data : null
    } catch (err) {
      if (active() && request === sequence.current) setState(previous => ({ ...previous, owner, month, data: previous.owner === owner && previous.month === month ? previous.data : null, loading: false, error: err.message }))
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
    if (context?.refresh !== refresh) throw new Error('The account or month changed. Open the action again.')
    const controller = new AbortController()
    controllers.current.add(controller)
    try {
      const data = await billingRequest(getAccessToken, '/api/billing', { ...input, action: actionName, month }, { owner, signal: controller.signal })
      if (scope.current === context) await refresh()
      return data
    } finally { controllers.current.delete(controller) }
  }, [getAccessToken, month, owner, refresh])

  const current = state.owner === owner && state.month === month
  return { data: current ? state.data : null, loading: !current || state.loading, error: current ? state.error : null, importError: current ? state.importError : null, refresh, action }
}
