import { useState, useEffect, useCallback, useRef, useLayoutEffect, useMemo } from 'react'
import { loadUserSettings, saveUserSettings, DEFAULT_SETTINGS, SETTINGS_KEY_PREFIX, sha256Hex } from '../lib/userSettings.js'
import { datedStudentMerges, currentMonthKey } from '../lib/calendarPayments.js'
import { loadRemote, saveRemoteSettings, importLocal, mergeRemoteChoices, setRemoteChoice, settingsDoc, acknowledgeRemotePriceReview } from '../lib/settingsClient.js'
import { loadLocalChoices, mapsToChoices, loadPending, clearPending, queuePendingSettings, rememberSettingsVersion, pendingChoiceKey, queuePendingChoice, loadSettingsBase, rememberChoiceRevisions, cacheChoices, choicesToMaps, replacePendingSettings } from '../lib/payments.js'

import { chooseSettingsValue, equalSettingsValue, rebaseSettings } from '../lib/settingsEdits.js'
import { normalizeLegacyPrices, reviewLegacyPrices, addedPriceChanges } from '../lib/invoicePrices.js'

const BACKUP_BASE_PREFIX = 'vocalCalc:settingsBackupBase:'
const PRICE_BACKUP_PREFIX = 'vocalCalc:legacyPrices:'
const EMPTY_PENDING = { settings: null, choices: [] }
const IMPORTED_KEY_PREFIX = 'vocalCalc:settingsImported:'
const BACKUP_KEY_PREFIX = 'vocalCalc:settingsBackup:'
export const STALE_SAVE_MESSAGE = "Settings were changed on another device, so this wasn't saved. Save again to keep your changes, or reload the page to see the other device's."
// How long the app waits for the saved copy before working from this browser.
export const SYNC_TIMEOUT_MS = 10_000

/**
 * Whether two settings copies hold the same values.
 * @param {object} a A settings copy.
 * @param {object} b Another.
 * @returns {boolean} Whether they match.
 */
function sameSettings(a, b) {
  return equalSettingsValue(settingsDoc(a), settingsDoc(b))
}

/**
 * A server copy as the settings shown and queued against: every key, legacy
 * prices normalized.
 * @param {{doc: object}} saved The server copy.
 * @returns {object} The settings.
 */
function savedSettings(saved) {
  return { ...DEFAULT_SETTINGS, ...normalizeLegacyPrices(saved.doc).doc }
}

/**
 * localStorage access that never throws (private windows, blocked storage).
 * @param {string} key Storage key.
 * @param {string | null} [value] Value to write; omitted to read, null to
 *   remove.
 * @returns {string | null | boolean} The stored value when reading, or whether
 *   a write succeeded.
 */
function local(key, value) {
  try {
    if (value === undefined) return globalThis.localStorage?.getItem(key) ?? null
    if (!globalThis.localStorage) return false
    if (value === null) globalThis.localStorage.removeItem(key)
    else globalThis.localStorage.setItem(key, value)
    return true
  } catch { /* a conflict backup must be persisted before clearing the outbox */ }
  return value === undefined ? null : false
}

/**
 * The browser copy kept for the teacher to choose, if any.
 * @param {string} hash The account's storage hash.
 * @returns {object | null} The kept settings.
 */
function readBackup(hash) {
  try {
    return JSON.parse(local(BACKUP_KEY_PREFIX + hash)) || null
  } catch {
    return null
  }
}

/**
 * Whether a failed sync is the server refusing the data (shown to the
 * teacher), rather than the server being unreachable (work offline quietly).
 * @param {Error} err The failure.
 * @returns {boolean} Whether to show it.
 */
function isRefusal(err) {
  return err?.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status)
}

/**
 * Load and save settings for the signed-in user, ignoring stale async results
 * after the user changes. A save updates state only after persistence succeeds.
 * Saves run one at a time, so each is sent against the version the previous
 * one produced; pass an updater (latest => next) to build on the latest copy.
 *
 * With `getAccessToken`, the server (api/settings.js) holds the settings and
 * this browser's localStorage copy is a cache, used when the server can't be
 * reached. Changes made then wait in an outbox (payments.js) and are sent on
 * the next sync. The first time a browser syncs, its settings fill an empty
 * account and its choices fill the account's gaps; settings that differ from
 * the account's are kept (in this browser, across reloads) as `localCopy`
 * until the teacher chooses.
 * @param {string|null} userEmail The signed-in user's email, or null.
 * @param {Function} [getAccessToken] Supplies a valid Google access token.
 * @returns {{settings: object, saveSettings: Function, isReady: boolean, choices: (object[]|null), localCopy: (object|null), applyLocalCopy: Function, keepSavedCopy: Function, revision: number, syncNotice: (string|null)}}
 *   Settings and their save action, loading status, the saved per-month
 *   choices once synced (null until then, or when working offline), the
 *   browser's differing copy with its two resolutions, a counter bumped
 *   when that copy replaces the one on screen, and a message when syncing
 *   was refused or left something out.
 */
export function useUserSettings(userEmail, getAccessToken) {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS)
  const [isReady, setIsReady] = useState(false)
  const [choices, setChoices] = useState(null)
  const [localCopy, setLocalCopy] = useState(null)
  const [syncNotice, setSyncNotice] = useState(null)
  const [choiceConflicts, setChoiceConflicts] = useState([])
  const [priceReview, setPriceReview] = useState(null)
  const [acknowledgedSettings, setAcknowledgedSettings] = useState(null)
  const [retry, setRetry] = useState(0)
  const retrySync = useCallback(() => setRetry(n => n + 1), [])
  const session = useRef(null)
  const snapshots = useRef(null)
  const knownBase = useRef(null)
  const cachedReadSequence = useRef(0)
  // Bumped when the teacher picks this browser's copy, so open forms start
  // over from it (App keys the settings pages with it).
  const [revision, setRevision] = useState(0)
  const [previousEmail, setPreviousEmail] = useState(userEmail)
  const userGeneration = useRef(0)
  // The server version this copy was loaded at; null while working offline.
  const version = useRef(null)
  // The settings as last shown, for updater saves.
  const latest = useRef(DEFAULT_SETTINGS)
  const saveQueue = useRef(Promise.resolve())
  const tokenRef = useRef(getAccessToken)
  useEffect(() => { tokenRef.current = getAccessToken }, [getAccessToken])
  const remote = !!getAccessToken

  if (previousEmail !== userEmail) {
    setPreviousEmail(userEmail)
    setIsReady(false)
    setChoices(null)
    setLocalCopy(null)
    setSyncNotice(null)
    setChoiceConflicts([])
    setPriceReview(null)
    setAcknowledgedSettings(null)
  }

  useLayoutEffect(() => {
    const active = { owner: userEmail, choices: new Map(), pending: new Map(), queues: new Map(), revisions: {}, ready: false, conflictStamp: -1 }
    session.current = active
    snapshots.current = null
    knownBase.current = null
    version.current = null
    latest.current = DEFAULT_SETTINGS
    saveQueue.current = Promise.resolve()
    return () => { session.current = null }
  }, [userEmail, remote])

  // `stamp` is the server's order for its conflict list (settingsRepository
  // read), so an older snapshot arriving late can't replace a newer one.
  const publishChoices = useCallback((active, rows, conflicts, stamp) => {
    if (session.current !== active) return
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const key = pendingChoiceKey(row)
        const current = active.choices.get(key)
        if (!current || (row.revision ?? 0) >= (current.revision ?? 0)) active.choices.set(key, row)
      }
      active.ready = true
      rememberChoiceRevisions(active.owner, rows).catch(() => {})
    }
    if (conflicts !== undefined && !(stamp < active.conflictStamp)) {
      if (Number.isSafeInteger(stamp)) active.conflictStamp = stamp
      setChoiceConflicts(conflicts)
    }
    // Offline, this browser's cached choices stand in for the saved ones.
    if (!active.ready && !active.offline) return
    const visible = new Map(active.ready ? active.choices : active.offline)
    for (const choice of active.pending.values()) visible.set(pendingChoiceKey(choice), choice)
    const values = [...visible.values()]
    setChoices(values)
    if (active.ready) cacheChoices(active.owner, choicesToMaps(values)).catch(() => {})
  }, [])

  /**
   * Shows a settings copy.
   * @param {object} next The settings.
   * @returns {void}
   */
  const show = useCallback((next) => {
    cachedReadSequence.current++
    latest.current = next
    setSettings(next)
  }, [])

  /**
   * Shows a saved copy and caches it in this browser.
   * @param {string} email The account it belongs to.
   * @param {{doc: object, version: number}} saved The server copy.
   * @param {boolean} [cache] Whether to write the browser cache.
   * @returns {object} The settings shown.
   */
  const adopt = useCallback((email, saved, cache = true) => {
    if (snapshots.current && saved.version < snapshots.current.version) return latest.current
    const next = savedSettings(saved)
    snapshots.current = saved
    knownBase.current = { ...saved, doc: settingsDoc(next) }
    version.current = saved.version
    setAcknowledgedSettings(null)
    show(next)
    if (cache) saveUserSettings(email, next).catch(() => {})
    rememberSettingsVersion(email, saved.version, undefined, settingsDoc(next)).catch(() => {})
    return next
  }, [show])

  /**
   * Fetches the saved copy, sends what this browser has that the account
   * doesn't (first sync, then the outbox), and shows the result.
   * @param {string} email The account.
   * @param {object} cached The copy this browser had.
   * @param {Function} isCurrent Whether this sync still applies.
   * @param {AbortSignal} signal Cancels its requests.
   * @returns {Promise<void>}
   */
  const sync = useCallback(async (email, cached, isCurrent, signal) => {
    const token = tokenRef.current
    const active = session.current
    const hash = await sha256Hex(email)
    const remembered = local(PRICE_BACKUP_PREFIX + hash)
    if (remembered && isCurrent()) {
      try { setPriceReview(JSON.parse(remembered)) } catch { /* keep the original copy */ }
    }
    let data = await loadRemote(token, email, signal)
    if (!isCurrent()) return
    const pending = await loadPending(email).catch(() => EMPTY_PENDING)
    if (!isCurrent()) return
    const snapshotChoices = async () => {
      const maps = await loadLocalChoices(email).catch(() => ({}))
      const queued = new Set([...pending.choices, ...active.pending.values()].map(pendingChoiceKey))
      return mapsToChoices(maps).filter(row => !queued.has(pendingChoiceKey(row)))
    }
    const hasLocal = !sameSettings(cached, DEFAULT_SETTINGS)
    let skipped = 0
    let conflict = readBackup(hash)
    let conflictBase = null
    try { conflictBase = JSON.parse(local(BACKUP_BASE_PREFIX + hash)) } catch { /* a legacy backup may have no base */ }
    const backupPrices = original => {
      const { changes } = normalizeLegacyPrices(original)
      if (!changes.length || remembered) return
      const record = { original, changes, reviewed: false }
      if (!local(PRICE_BACKUP_PREFIX + hash, JSON.stringify(record))) throw new Error('Keep a browser backup before migrating rounded prices.')
      setPriceReview(record)
    }
    if (data.settings) backupPrices(data.settings.doc)
    let importedHere = false
    if (!data.settings) {
      // An empty account: this browser's copy, offline edits included, fills it.
      const localChoices = await snapshotChoices()
      if (!isCurrent()) return
      if (hasLocal || pending.settings || localChoices.length) {
        backupPrices(pending.settings?.doc ?? cached)
        data = await importLocal(token, email, pending.settings?.doc ?? cached, localChoices, signal)
        if (!isCurrent()) return
        skipped += data.skipped ?? 0
        importedHere = data.imported === true
      }
    }
    if (!isCurrent()) return
    // If another device filled the account during import, handle it just as
    // an account that was already filled when we loaded it.
    if (data.settings && !importedHere) {
      if (!local(IMPORTED_KEY_PREFIX + hash)) {
        // First sync here: this browser's choices fill the account's gaps,
        // and differing settings are kept for the teacher to choose.
        const localChoices = await snapshotChoices()
        if (!isCurrent()) return
        if (localChoices.length) {
          const merged = await mergeRemoteChoices(token, email, localChoices, false, signal)
          if (!isCurrent()) return
          data = { ...data, ...merged }
          skipped += merged.skipped ?? 0
        }
        if (hasLocal && !sameSettings(cached, data.settings.doc)) conflict = cached
      }
      if (pending.settings && !sameSettings(pending.settings.doc, data.settings.doc)) {
        // Saved offline: applies as-is when nothing changed since, otherwise
        // the teacher chooses. An earlier attempt may already have imported
        // this very copy, in which case it needs no save or conflict prompt.
        let mergedDoc = pending.settings.doc
        let unresolved = false
        if ((pending.settings.baseVersion ?? 0) !== data.settings.version) {
          if (pending.settings.baseDoc) {
            mergedDoc = rebaseSettings(pending.settings.baseDoc, data.settings.doc, pending.settings.doc, () => {
              unresolved = true
              return false
            })
          } else unresolved = true
        }
        if (!unresolved) {
          if (!isCurrent()) return
          try {
            data = { ...data, settings: await saveRemoteSettings(token, email, mergedDoc, data.settings.version, signal) }
            if (!isCurrent()) return
          } catch (err) {
            if (err.status !== 409 || !err.body?.current) throw err
            data = { ...data, settings: err.body.current }
            unresolved = true
          }
        }
        if (unresolved) {
          conflict = pending.settings.doc
          conflictBase = pending.settings.baseDoc ?? null
        }
      }
    }
    if (!isCurrent()) return
    const acknowledged = []
    const refused = []
    let deferred = 0
    for (let offset = 0; offset < pending.choices.length; offset += 40) {
      const batch = pending.choices.slice(offset, offset + 40)
      const operations = await Promise.all(batch.map(async row => row.operationId ? row : {
        ...row, operationId: await sha256Hex(JSON.stringify([email, 'legacy choice', row])), baseRevision: null,
      }))
      if (!isCurrent()) return
      const merged = await mergeRemoteChoices(token, email, operations, true, signal)
      if (!isCurrent()) return
      if (!Array.isArray(merged.acknowledgements) || merged.acknowledgements.length !== operations.length
        || operations.some((operation, index) => merged.acknowledgements[index]?.operationId !== operation.operationId)) {
        throw new Error('Queued monthly choices could not be verified. Retry sync.')
      }
      data = { ...data, ...merged }
      // A deferred edit waits for its earlier edit and stays queued.
      acknowledged.push(...batch.filter((_, index) => !merged.acknowledgements[index].deferred))
      deferred += merged.acknowledgements.filter(ack => ack.deferred).length
      refused.push(...merged.acknowledgements.filter(ack => ack.refused).map(ack => ack.refused))
    }
    if (!isCurrent()) return
    if (conflict && data.settings && !sameSettings(conflict, data.settings.doc)) {
      // This is the only copy left after adoption/outbox cleanup. A failed
      // backup write must leave both the cached settings and outbox intact.
      if (!local(BACKUP_BASE_PREFIX + hash, conflictBase ? JSON.stringify(conflictBase) : null) || !local(BACKUP_KEY_PREFIX + hash, JSON.stringify(conflict))) throw new Error('Could not keep this browser\'s settings for review.')
    } else {
      conflict = null
      local(BACKUP_KEY_PREFIX + hash, null)
    }
    local(IMPORTED_KEY_PREFIX + hash, '1')
    if (pending.settings || acknowledged.length) {
      await clearPending(email, { settings: pending.settings, choices: acknowledged }).catch(() => {})
    }
    else await clearPending(email, EMPTY_PENDING).catch(() => {})
    for (const row of acknowledged) active.pending.delete(row.operationId ?? pendingChoiceKey(row))
    if (!isCurrent()) return
    setLocalCopy(conflict ? { ...DEFAULT_SETTINGS, ...conflict } : null)
    setSyncNotice([
      skipped ? `${skipped} old ${skipped === 1 ? 'entry' : 'entries'} from this browser couldn't be saved to your account and ${skipped === 1 ? 'was' : 'were'} left out.` : null,
      deferred ? `${deferred} monthly ${deferred === 1 ? 'choice is' : 'choices are'} waiting for an earlier edit to sync.` : null,
      refused.length ? `${refused.length} monthly ${refused.length === 1 ? 'choice' : 'choices'} saved offline ${refused.length === 1 ? 'was' : 'were'} refused and not saved: ${[...new Set(refused)].join(' ')} Check the calculator and enter ${refused.length === 1 ? 'it' : 'them'} again.` : null,
    ].filter(Boolean).join(' ') || null)
    if (data.settings) {
      const shown = adopt(email, data.settings)
      // Merges saved before they had months are dated once, on the saved copy.
      const merges = datedStudentMerges(shown.student_merges, currentMonthKey())
      if (merges !== shown.student_merges) {
        try {
          const saved = await saveRemoteSettings(token, email, { ...shown, student_merges: merges }, version.current, signal)
          if (isCurrent()) adopt(email, saved)
        } catch (err) {
          // Dated again on the next load; the copy shown is still the saved one.
          console.error('Could not date student merges:', err)
        }
      }
    } else {
      version.current = 0
      await rememberSettingsVersion(email, 0).catch(() => {})
    }
    if (isCurrent()) publishChoices(active, data.choices ?? [], data.conflicts ?? [], data.conflictStamp)
  }, [adopt, publishChoices])

  useEffect(() => {
    const generationRef = userGeneration
    const generation = ++generationRef.current
    if (!userEmail) return
    const active = session.current
    const controller = new AbortController()
    let timedOut = false
    const isCurrent = () => session.current === active && generationRef.current === generation && !timedOut
    async function initialize() {
      let cacheError = false
      const [cached, base, pending] = await Promise.all([
        loadUserSettings(userEmail).catch(() => { cacheError = true; return DEFAULT_SETTINGS }),
        loadSettingsBase(userEmail).catch(() => null),
        loadPending(userEmail).catch(() => EMPTY_PENDING),
      ])
      if (!isCurrent()) return
      if (base) {
        active.revisions = base.choiceRevisions
        if (!knownBase.current) knownBase.current = { version: base.version, doc: base.doc ?? settingsDoc(cached) }
      }
      if (!snapshots.current) show(pending.settings?.doc ?? cached)
      for (const row of pending.choices) if (!active.pending.has(row.operationId ?? pendingChoiceKey(row))) {
        active.pending.set(row.operationId ?? pendingChoiceKey(row), row)
      }
      if (remote) {
        let timer
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('Settings took too long to load.'), { timeout: true })), SYNC_TIMEOUT_MS)
        })
        try {
          await Promise.race([sync(userEmail, cached, isCurrent, controller.signal), timeout])
        } catch (err) {
          if (err.timeout) {
            timedOut = true
            controller.abort()
          }
          if (session.current === active && generationRef.current === generation) {
            version.current = null
            setSyncNotice(cacheError ? 'Account settings and browser storage are unavailable. Defaults are shown.'
              : isRefusal(err) ? `Settings aren't syncing to your account: ${err.message} Changes are kept in this browser.`
                : `Settings sync is unavailable. ${err.message} Changes can be kept in this browser.`)
            // Offline, the cached choices show; queued edits must show over them.
            if (!active.ready && active.pending.size) {
              const maps = await loadLocalChoices(userEmail).catch(() => ({}))
              if (session.current === active && generationRef.current === generation && !active.ready) {
                active.offline = new Map(mapsToChoices(maps).map(row => [pendingChoiceKey(row), row]))
                publishChoices(active)
              }
            }
          }
        } finally {
          clearTimeout(timer)
        }
      } else if (cacheError) setSyncNotice('Browser settings are unavailable. Defaults are shown.')
      if (session.current === active && generationRef.current === generation) setIsReady(true)
    }
    // Serialize settings loads and saves. Choice operations use their own revisions.
    const run = retry ? saveQueue.current.then(initialize) : initialize()
    saveQueue.current = run.catch(() => {})
    return () => {
      generationRef.current++
      controller.abort()
    }
  }, [userEmail, remote, sync, show, retry, publishChoices])

  useEffect(() => {
    if (!userEmail || !remote) return
    window.addEventListener('online', retrySync)
    return () => window.removeEventListener('online', retrySync)
  }, [remote, retrySync, userEmail])

  // Another tab saved settings: reload, so a later save here doesn't write
  // this tab's outdated copy back over it (e.g. erasing a just-saved
  // default_message when a price is edited in an older tab). Synced, the
  // version check does this instead: an outdated save is refused, and open
  // forms are never swapped under unsaved edits.
  useEffect(() => {
    if (!userEmail) return
    const onStorage = (e) => {
      if (!e.key?.startsWith(SETTINGS_KEY_PREFIX) || version.current !== null) return
      const generation = userGeneration.current
      const read = ++cachedReadSequence.current
      loadUserSettings(userEmail).then(s => {
        if (userGeneration.current === generation && cachedReadSequence.current === read && version.current === null) {
          if (!remote) {
            show(s)
            return
          }
          void loadPending(userEmail).then(pending => {
            if (userGeneration.current === generation && cachedReadSequence.current === read && !pending.settings) show(s)
          }).catch(() => {})
        }
      }).catch(() => {})
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [userEmail, show, remote])

  const saveSettings = useCallback((next, { base, choose } = {}) => {
    if (!userEmail) return Promise.resolve()
    const active = session.current
    const current = () => active && session.current === active && active.owner === userEmail
    const run = saveQueue.current.then(async () => {
      if (!current()) throw new Error('Sign in again before saving settings.')
      const draft = typeof next === 'function' ? next(latest.current) : next
      let doc = base && choose ? rebaseSettings(base, latest.current, draft, choose) : draft
      const previousPrices = normalizeLegacyPrices(latest.current).changes
      if (normalizeLegacyPrices(doc).changes.some(change => !previousPrices.some(previous => equalSettingsValue(previous, change)))) {
        throw new Error('Enter prices with at most two decimal places.')
      }
      if (!remote) {
        await saveUserSettings(userEmail, doc)
        if (current()) show(doc)
        return { doc }
      }
      if (version.current !== null) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const saved = await saveRemoteSettings(tokenRef.current, userEmail, doc, version.current)
            if (current()) adopt(userEmail, saved)
            return saved
          } catch (err) {
            if (!current()) throw err
            if (err.status === 409 && err.body && Object.hasOwn(err.body, 'current')) {
              adopt(userEmail, err.body.current ?? { doc: DEFAULT_SETTINGS, version: 0 })
              if (!base || !choose || attempt > 0) throw new Error(STALE_SAVE_MESSAGE, { cause: err })
              doc = rebaseSettings(base, latest.current, draft, choose)
              continue
            }
            if (isRefusal(err)) throw err
            version.current = null
            break
          }
        }
      }
      await queuePendingSettings(userEmail, settingsDoc(doc), undefined, knownBase.current)
      if (!current()) return { doc, queued: true }
      show(doc)
      setSyncNotice('Settings are saved on this browser and waiting to sync.')
      await saveUserSettings(userEmail, doc).catch(() => {})
      return { doc, queued: true }
    })
    saveQueue.current = run.catch(() => {})
    return run
  }, [userEmail, adopt, show, remote])

  const saveInvoiceChoice = useCallback((input, resolution) => {
    const active = session.current
    if (!active || active.owner !== userEmail) return Promise.reject(new Error('Sign in again to edit monthly choices.'))
    const key = pendingChoiceKey(input)
    const run = (active.queues.get(key) ?? Promise.resolve()).then(async () => {
      if (session.current !== active) throw new Error('The account changed. Open the choice again.')
      const predecessor = [...active.pending.values()].findLast(row => pendingChoiceKey(row) === key)
      const choice = {
        ...input, value: input.kind === 'excluded' ? (input.value ? true : null) : input.value ?? null,
        operationId: crypto.randomUUID(),
        baseRevision: active.choices.get(key)?.revision ?? active.revisions[key] ?? (active.ready ? 0 : null),
        ...(predecessor?.operationId ? { previousOperationId: predecessor.operationId } : {}),
        ...resolution,
      }
      if ((active.ready && !predecessor) || resolution) {
        try {
          const data = await setRemoteChoice(tokenRef.current, userEmail, choice)
          if (data.operationId !== choice.operationId || typeof data.saved !== 'boolean' || !Array.isArray(data.choices)) throw new Error('The choice response could not be verified.')
          if (session.current !== active) return choice
          publishChoices(active, data.choices, data.conflicts, data.conflictStamp)
          if (data.settings && data.settings.version > (snapshots.current?.version ?? 0)) {
            if (version.current !== null) adopt(userEmail, data.settings)
            else retrySync()
          }
          if (!data.saved) throw Object.assign(new Error('This choice changed elsewhere. Compare the values before issuing the invoice.'), { status: 409 })
          return active.choices.get(key) ?? choice
        } catch (err) {
          if (isRefusal(err) || resolution || session.current !== active) throw err
        }
      }
      await queuePendingChoice(userEmail, choice)
      if (session.current === active) {
        active.pending.set(choice.operationId, choice)
        setSyncNotice('Monthly choices are saved on this browser and waiting to sync.')
        publishChoices(active)
      }
      return choice
    })
    active.queues.set(key, run.catch(() => {}))
    return run
  }, [userEmail, publishChoices, adopt, retrySync])

  const resolveChoice = useCallback((conflict, keepSaved) => saveInvoiceChoice(conflict, {
    conflictId: conflict.id, keepSaved, baseRevision: conflict.baseRevision,
  }).catch(error => {
    if (error.status === 409) retrySync()
    throw error
  }), [saveInvoiceChoice, retrySync])

  const keepSavedCopy = useCallback(async () => {
    const active = session.current
    if (!userEmail || active?.owner !== userEmail) return
    const hash = await sha256Hex(userEmail)
    if (session.current !== active) return
    const retained = readBackup(hash)
    if (retained && !sameSettings(retained, localCopy)) {
      setLocalCopy({ ...DEFAULT_SETTINGS, ...retained })
      throw new Error('This browser’s backup changed. Review the updated copy.')
    }
    if (!local(BACKUP_KEY_PREFIX + hash, null)) throw new Error('The browser copy could not be cleared.')
    local(BACKUP_BASE_PREFIX + hash, null)
    setLocalCopy(null)
    setRevision(r => r + 1)
  }, [userEmail, localCopy])

  const applyLocalCopy = useCallback(async () => {
    const active = session.current
    if (!localCopy || active?.owner !== userEmail) return
    const hash = await sha256Hex(userEmail)
    if (session.current !== active) return
    let base
    try { base = JSON.parse(local(BACKUP_BASE_PREFIX + hash)) } catch { /* old backup */ }
    // A legacy copy may hold sub-agora prices: round them as an import does,
    // with the account-level review that blocks invoices until acknowledged.
    // Otherwise the account's review stands: a browser copy can't clear it.
    const accountReview = latest.current.price_review ?? null
    const { doc: copy, changes } = reviewLegacyPrices(localCopy)
    if (!changes.length) copy.price_review = accountReview
    if (base) base = { ...normalizeLegacyPrices(base).doc, price_review: accountReview }
    const saved = await saveSettings(copy, base ? { base, choose: chooseSettingsValue } : undefined)
    if (session.current !== active) return
    if (saved?.queued) throw new Error('This copy is queued. Keep the backup until the account confirms the save.')
    await keepSavedCopy()
  }, [localCopy, saveSettings, keepSavedCopy, userEmail])

  // The account's review (set when an import rounded prices) applies in every
  // browser; this browser's own record covers a copy it rounded itself.
  const accountReview = acknowledgedSettings ? acknowledgedSettings.doc.price_review : settings.price_review
  // Roundings in a queued copy that the acknowledged account copy lacks.
  const queuedPriceChanges = useMemo(() => acknowledgedSettings ? addedPriceChanges(settings, acknowledgedSettings.doc) : [],
    [settings, acknowledgedSettings])
  const shownPriceReview = useMemo(() => {
    if (!queuedPriceChanges.length) return accountReview && !accountReview.reviewed ? accountReview : priceReview
    const reviewChanges = new Map([...(accountReview?.reviewed ? [] : accountReview?.changes ?? []), ...queuedPriceChanges]
      .map(change => [JSON.stringify(change.path), change]))
    return { changes: [...reviewChanges.values()], reviewed: false }
  }, [queuedPriceChanges, accountReview, priceReview])

  const acknowledgePrices = useCallback(async () => {
    const active = session.current
    if (!shownPriceReview || active?.owner !== userEmail) return
    if (queuedPriceChanges.length && !accountReview) {
      throw new Error('Sync the queued price changes before acknowledging them.')
    }
    if (accountReview) {
      // Only this action clears the review; ordinary saves can't. It bumps
      // the version, so it waits its turn with this browser's saves.
      const run = saveQueue.current.then(async () => {
        if (session.current !== active) return
        const reconcile = async saved => {
          const adoptSaved = async () => {
            const known = await loadSettingsBase(userEmail).catch(() => null)
            if (session.current !== active) return
            // Another tab may have cached a newer copy meanwhile: keep it.
            adopt(userEmail, saved, (known?.version ?? 0) <= saved.version)
          }
          const pending = await loadPending(userEmail)
          if (session.current !== active) return
          if (!pending.settings) return adoptSaved()
          let queued = pending.settings
          // Acknowledgement never chooses between settings copies. When this
          // call's clearing was the only change since the queued edit's base,
          // the edit moves onto it unchanged (a legacy edit without a base copy
          // too), minus the review it cleared. Otherwise normal sync compares
          // the original base.
          const baseDoc = settingsDoc(savedSettings(saved))
          const unreviewed = doc => ({ ...doc, price_review: null })
          if (saved.cleared === true && (queued.baseVersion ?? 0) + 1 === saved.version
            && (!queued.baseDoc || equalSettingsValue(unreviewed(queued.baseDoc), unreviewed(baseDoc)))) {
            const ownReview = !equalSettingsValue(queued.doc.price_review ?? null, accountReview)
            const doc = ownReview ? queued.doc : { ...queued.doc, price_review: saved.doc.price_review ?? null }
            const next = { doc, baseVersion: saved.version, baseDoc }
            // The queued edit and the remembered base move in one write, so
            // later offline saves and reloads queue against the new base too.
            const replaced = await replacePendingSettings(userEmail, queued, next).catch(() => false)
            if (session.current !== active) return
            if (replaced) {
              queued = next
              // Offline saves queue against knownBase, so it must match the
              // moved edit's base even if a newer copy was shown meanwhile.
              knownBase.current = { ...saved, doc: baseDoc }
              if (!snapshots.current || saved.version >= snapshots.current.version) {
                snapshots.current = saved
                await saveUserSettings(userEmail, { ...DEFAULT_SETTINGS, ...doc }).catch(() => {})
              }
            } else {
              // Another tab queued a newer copy (or sent it): show that one.
              // Unreadable storage proves nothing, so keep showing this one.
              queued = (await loadPending(userEmail).catch(() => ({ settings: queued }))).settings
            }
            if (session.current !== active) return
            if (!queued) {
              await adoptSaved()
              retrySync()
              return
            }
          }
          // A newer snapshot may have been adopted while reconciling the outbox.
          if (!snapshots.current || saved.version >= snapshots.current.version) {
            version.current = null
            setAcknowledgedSettings(saved)
            show({ ...DEFAULT_SETTINGS, ...queued.doc })
          }
          // Send the queued edit now rather than waiting to come back online.
          retrySync()
        }
        try {
          const saved = await acknowledgeRemotePriceReview(tokenRef.current, userEmail, accountReview)
          if (session.current === active) await reconcile(saved)
        } catch (err) {
          if (session.current === active && err.status === 409 && err.body?.current) await reconcile(err.body.current)
          throw err
        }
      })
      saveQueue.current = run.catch(() => {})
      await run
      if (session.current !== active) return
    }
    if (!priceReview || priceReview.reviewed) return
    const hash = await sha256Hex(userEmail)
    if (session.current !== active) return
    const reviewed = { ...priceReview, reviewed: true }
    if (!local(PRICE_BACKUP_PREFIX + hash, JSON.stringify(reviewed))) throw new Error('The price review could not be saved on this browser.')
    setPriceReview(reviewed)
  }, [userEmail, priceReview, shownPriceReview, accountReview, queuedPriceChanges, adopt, show, retrySync])

  return { settings, saveSettings, isReady, choices, saveInvoiceChoice, choiceConflicts, resolveChoice,
    localCopy, applyLocalCopy, keepSavedCopy, revision, syncNotice, retrySync, priceReview: shownPriceReview, acknowledgePrices }
}
