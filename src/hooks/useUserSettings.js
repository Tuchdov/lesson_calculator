import { useState, useEffect, useCallback, useRef } from 'react'
import { loadUserSettings, saveUserSettings, DEFAULT_SETTINGS, SETTINGS_KEY_PREFIX, sha256Hex } from '../lib/userSettings.js'
import { datedStudentMerges, currentMonthKey } from '../lib/calendarPayments.js'
import { loadRemote, saveRemoteSettings, importLocal, mergeRemoteChoices, settingsDoc } from '../lib/settingsClient.js'
import { loadLocalChoices, mapsToChoices, loadPending, clearPending, queuePendingSettings, rememberSettingsVersion } from '../lib/payments.js'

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
  return JSON.stringify(settingsDoc(a)) === JSON.stringify(settingsDoc(b))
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
  }

  /**
   * Shows a settings copy.
   * @param {object} next The settings.
   * @returns {void}
   */
  const show = useCallback((next) => {
    latest.current = next
    setSettings(next)
  }, [])

  /**
   * Shows a saved copy and caches it in this browser.
   * @param {string} email The account it belongs to.
   * @param {{doc: object, version: number}} saved The server copy.
   * @returns {object} The settings shown.
   */
  const adopt = useCallback((email, saved) => {
    const next = { ...DEFAULT_SETTINGS, ...saved.doc }
    version.current = saved.version
    show(next)
    saveUserSettings(email, next).catch(() => {})
    rememberSettingsVersion(email, saved.version).catch(() => {})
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
    const hash = await sha256Hex(email)
    let data = await loadRemote(token, email, signal)
    if (!isCurrent()) return
    const pending = await loadPending(email)
    const hasLocal = !sameSettings(cached, DEFAULT_SETTINGS)
    let skipped = 0
    let conflict = readBackup(hash)
    let importedHere = false
    if (!data.settings) {
      // An empty account: this browser's copy, offline edits included, fills it.
      const localChoices = mapsToChoices(await loadLocalChoices(email))
      if (!isCurrent()) return
      if (hasLocal || pending.settings || localChoices.length) {
        data = await importLocal(token, email, pending.settings?.doc ?? cached, localChoices, signal)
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
        const localChoices = mapsToChoices(await loadLocalChoices(email))
        if (!isCurrent()) return
        if (localChoices.length) {
          const merged = await mergeRemoteChoices(token, email, localChoices, false, signal)
          data = { ...data, choices: merged.choices }
          skipped += merged.skipped ?? 0
        }
        if (hasLocal && !sameSettings(cached, data.settings.doc)) conflict = cached
      }
      if (pending.settings && !sameSettings(pending.settings.doc, data.settings.doc)) {
        // Saved offline: applies as-is when nothing changed since, otherwise
        // the teacher chooses. An earlier attempt may already have imported
        // this very copy, in which case it needs no save or conflict prompt.
        if ((pending.settings.baseVersion ?? 0) === data.settings.version) {
          if (!isCurrent()) return
          try {
            data = { ...data, settings: await saveRemoteSettings(token, email, pending.settings.doc, data.settings.version, signal) }
          } catch (err) {
            if (err.status !== 409 || !err.body?.current) throw err
            data = { ...data, settings: err.body.current }
            conflict = pending.settings.doc
          }
        } else {
          conflict = pending.settings.doc
        }
      }
    }
    // Replay queued choices even after an import, including offline clears
    // which aren't represented in the browser's maps.
    if (!isCurrent()) return
    if (pending.choices.length) {
      const merged = await mergeRemoteChoices(token, email, pending.choices, true, signal)
      data = { ...data, choices: merged.choices }
      skipped += merged.skipped ?? 0
    }
    if (!isCurrent()) return
    if (conflict && data.settings && !sameSettings(conflict, data.settings.doc)) {
      // This is the only copy left after adoption/outbox cleanup. A failed
      // backup write must leave both the cached settings and outbox intact.
      if (!local(BACKUP_KEY_PREFIX + hash, JSON.stringify(conflict))) throw new Error('Could not keep this browser\'s settings for review.')
    } else {
      conflict = null
      local(BACKUP_KEY_PREFIX + hash, null)
    }
    local(IMPORTED_KEY_PREFIX + hash, '1')
    await clearPending(email, pending)
    if (!isCurrent()) return
    setLocalCopy(conflict ? { ...DEFAULT_SETTINGS, ...conflict } : null)
    setSyncNotice(skipped ? `${skipped} old ${skipped === 1 ? 'entry' : 'entries'} from this browser couldn't be saved to your account and ${skipped === 1 ? 'was' : 'were'} left out.` : null)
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
      await rememberSettingsVersion(email, 0)
    }
    if (isCurrent()) setChoices(data.choices ?? [])
  }, [adopt])

  useEffect(() => {
    const generationRef = userGeneration
    const generation = ++generationRef.current
    version.current = null
    if (!userEmail) return
    const controller = new AbortController()
    let timedOut = false
    const isCurrent = () => generationRef.current === generation && !timedOut
    loadUserSettings(userEmail).then(async s => {
      if (!isCurrent()) return
      show(s)
      // Synced, the app waits for the saved copy: the Settings and Custom
      // Prices forms copy settings when they open, and a form opened on this
      // browser's older copy would save it back over newer changes. A sync
      // that hangs gives up, and the app works from this browser.
      if (remote) {
        let timer
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('Settings took too long to load.'), { timeout: true })), SYNC_TIMEOUT_MS)
        })
        try {
          await Promise.race([sync(userEmail, s, isCurrent, controller.signal), timeout])
        } catch (err) {
          if (err.timeout) {
            timedOut = true
            controller.abort()
          }
          if (generationRef.current === generation) {
            // Offline or not configured: keep working from this browser;
            // changes wait in the outbox for the next sync.
            console.error('Settings are not synced:', err)
            version.current = null
            if (isRefusal(err)) setSyncNotice(`Settings aren't syncing to your account: ${err.message} Changes are kept in this browser.`)
          }
        } finally {
          clearTimeout(timer)
        }
      }
      if (generationRef.current === generation) setIsReady(true)
    })
    return () => {
      generationRef.current++
      controller.abort()
    }
  }, [userEmail, remote, sync, show])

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
      loadUserSettings(userEmail).then(s => {
        if (userGeneration.current === generation) show(s)
      })
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [userEmail, show])

  const saveSettings = useCallback((next) => {
    if (!userEmail) return Promise.resolve()
    const generation = userGeneration.current
    const current = () => userGeneration.current === generation
    // Persist BEFORE updating in-memory state. If the save throws (a refused
    // stale save, quota exceeded), state must stay at the last-persisted
    // value so a caller's dirty/unsaved-changes check stays truthful —
    // setting state first would make a failed save look saved.
    const run = saveQueue.current.then(async () => {
      if (!current()) return
      const doc = typeof next === 'function' ? next(latest.current) : next
      if (version.current === null) {
        await saveUserSettings(userEmail, doc)
        if (remote) await queuePendingSettings(userEmail, settingsDoc(doc))
        if (current()) show(doc)
        return
      }
      let saved
      try {
        saved = await saveRemoteSettings(tokenRef.current, userEmail, doc, version.current)
      } catch (err) {
        if (err.status === 409 && err.body?.current && current()) {
          // The newer copy goes under the open form, so saving again keeps the
          // other device's changes to everything this form doesn't edit.
          adopt(userEmail, err.body.current)
          throw new Error(STALE_SAVE_MESSAGE, { cause: err })
        }
        throw err
      }
      if (current()) adopt(userEmail, saved)
    })
    saveQueue.current = run.catch(() => {})
    return run
  }, [userEmail, adopt, show, remote])

  /**
   * Forgets the kept browser copy once the teacher has chosen.
   * @returns {Promise<void>}
   */
  const resolveLocalCopy = useCallback(async () => {
    if (userEmail) local(BACKUP_KEY_PREFIX + await sha256Hex(userEmail), null)
    setLocalCopy(null)
  }, [userEmail])

  const applyLocalCopy = useCallback(async () => {
    if (!localCopy) return
    await saveSettings(localCopy)
    await resolveLocalCopy()
    setRevision(r => r + 1)
  }, [localCopy, saveSettings, resolveLocalCopy])
  const keepSavedCopy = resolveLocalCopy

  return { settings, saveSettings, isReady, choices, localCopy, applyLocalCopy, keepSavedCopy, revision, syncNotice }
}
