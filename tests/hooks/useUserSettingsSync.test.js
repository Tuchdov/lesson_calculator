import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useUserSettings, STALE_SAVE_MESSAGE, SYNC_TIMEOUT_MS } from '../../src/hooks/useUserSettings.js'
import { loadRemote, saveRemoteSettings, importLocal, mergeRemoteChoices, setRemoteChoice, acknowledgeRemotePriceReview } from '../../src/lib/settingsClient.js'
import { DEFAULT_SETTINGS, saveUserSettings, loadUserSettings, sha256Hex } from '../../src/lib/userSettings.js'
import { saveAmountOverride, saveExcludedStudent, saveChoice, loadPending, queuePendingSettings, queuePendingChoice, clearPending, rememberSettingsVersion } from '../../src/lib/payments.js'
import { deferred } from './deferred.js'

vi.mock('../../src/lib/payments.js', async importOriginal => {
  const original = await importOriginal()
  return { ...original, clearPending: vi.fn(original.clearPending) }
})

vi.mock('../../src/lib/settingsClient.js', async importOriginal => ({
  settingsDoc: (await importOriginal()).settingsDoc,
  loadRemote: vi.fn(),
  saveRemoteSettings: vi.fn(),
  importLocal: vi.fn(),
  mergeRemoteChoices: vi.fn(),
  setRemoteChoice: vi.fn(),
  acknowledgeRemotePriceReview: vi.fn(),
}))

const email = 'teacher@example.com'
const token = async () => 'token'
const browser = { ...DEFAULT_SETTINGS, default_message: 'from this browser', custom_prices: { Dana: { 60: 200, 45: 150, 30: 100 } } }
const savedDoc = { ...DEFAULT_SETTINGS, default_message: 'saved on the server' }

/**
 * Renders the hook for the teacher and waits for the first sync to settle.
 * @returns {Promise<object>} The renderHook result.
 */
async function synced() {
  const hook = renderHook(() => useUserSettings(email, token))
  await waitFor(() => expect(hook.result.current.isReady).toBe(true))
  return hook
}

beforeEach(async () => {
  localStorage.clear()
  vi.clearAllMocks()
  clearPending.mockImplementation((await vi.importActual('../../src/lib/payments.js')).clearPending)
  saveRemoteSettings.mockImplementation(async (_t, _o, settings, baseVersion) => ({ doc: settings, version: baseVersion + 1 }))
  mergeRemoteChoices.mockImplementation(async (_t, _o, choices, overwrite) => ({
    skipped: 0, choices,
    ...(overwrite ? { acknowledgements: choices.map(row => ({ operationId: row.operationId })) } : {}),
  }))
  vi.useRealTimers()
})

describe('useUserSettings synced with the server', () => {
  it('preserves browser settings and sends local choices when another device wins the import race', async () => {
    await saveUserSettings(email, browser)
    await queuePendingSettings(email, browser)
    await saveAmountOverride(email, '2026-11', 'Noa', 150)
    await saveChoice(email, { kind: 'amount', month: '2026-11', key: 'Dana', value: 200 }, null)
    loadRemote.mockResolvedValue({ settings: null, choices: [] })
    importLocal.mockResolvedValue({ imported: false, settings: { doc: savedDoc, version: 1 }, choices: [] })
    const first = await synced()
    expect(first.result.current.settings).toEqual(savedDoc)
    expect(first.result.current.localCopy).toEqual(browser)
    expect(saveRemoteSettings).not.toHaveBeenCalled()
    expect(mergeRemoteChoices).toHaveBeenCalledWith(token, email, expect.arrayContaining([{ month: '2026-11', kind: 'amount', key: 'Noa', value: 150 }]), false, expect.any(AbortSignal))
    expect(mergeRemoteChoices).toHaveBeenCalledWith(token, email, [expect.objectContaining({ month: '2026-11', kind: 'amount', key: 'Dana', value: 200, baseRevision: null, operationId: expect.any(String) })], true, expect.any(AbortSignal))
    expect(await loadPending(email)).toEqual({ settings: null, choices: [] })
    first.unmount()
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 1 }, choices: [] })
    expect((await synced()).result.current.localCopy).toEqual(browser)
  })

  it('does not prompt for an offline copy already imported by an earlier sync', async () => {
    await saveUserSettings(email, browser)
    await queuePendingSettings(email, browser)
    loadRemote.mockResolvedValue({ settings: { doc: browser, version: 1 }, choices: [] })
    const { result } = await synced()
    expect(result.current.localCopy).toBeNull()
    expect(saveRemoteSettings).not.toHaveBeenCalled()
    expect(await loadPending(email)).toEqual({ settings: null, choices: [] })
  })

  it('normalizes a legacy null base version to zero when comparing offline saves', async () => {
    await saveUserSettings(email, browser)
    const hash = await sha256Hex(email)
    localStorage.setItem('vocalCalc:settingsPending:' + hash, JSON.stringify({ settings: { doc: browser, baseVersion: null } }))
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 0 }, choices: [] })
    const { result } = await synced()
    expect(saveRemoteSettings).toHaveBeenCalledWith(token, email, browser, 0, expect.any(AbortSignal))
    expect(result.current.settings).toEqual(browser)
    expect(result.current.localCopy).toBeNull()
  })

  it('keeps the outbox and first-sync status when a sync is abandoned before storing its conflict', async () => {
    await saveUserSettings(email, browser)
    await queuePendingSettings(email, browser)
    await saveChoice(email, { kind: 'amount', month: '2026-11', key: 'Dana', value: 200 }, null)
    const hash = await sha256Hex(email)
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 2 }, choices: [] })
    let finish
    mergeRemoteChoices.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const hook = renderHook(() => useUserSettings(email, token))
    await waitFor(() => expect(mergeRemoteChoices).toHaveBeenCalled())
    hook.unmount()
    await act(async () => { finish({ choices: [] }) })
    expect(clearPending).not.toHaveBeenCalled()
    expect((await loadPending(email)).settings.doc).toEqual(browser)
    expect(localStorage.getItem('vocalCalc:settingsImported:' + hash)).toBeNull()
    expect(await loadUserSettings(email)).toEqual(browser)
  })

  it.each([false, true])('backs up a conflict before cleanup even when cleanup outlasts the sync timeout (outbox: %s)', async queued => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await saveUserSettings(email, browser)
    if (queued) await queuePendingSettings(email, browser)
    const hash = await sha256Hex(email)
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 2 }, choices: [] })
    const original = (await vi.importActual('../../src/lib/payments.js')).clearPending
    let finish
    clearPending.mockImplementationOnce(async (...args) => {
      expect(JSON.parse(localStorage.getItem('vocalCalc:settingsBackup:' + hash))).toEqual(browser)
      await new Promise(resolve => { finish = resolve })
      return original(...args)
    })
    const hook = renderHook(() => useUserSettings(email, token))
    await waitFor(() => expect(clearPending).toHaveBeenCalled())
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_TIMEOUT_MS + 10) })
    expect(hook.result.current.isReady).toBe(true)
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(10) })
    expect(hook.result.current.settings).toEqual(browser)
    hook.unmount()
    vi.useRealTimers()
    const reloaded = await synced()
    expect(reloaded.result.current.settings).toEqual(savedDoc)
    expect(reloaded.result.current.localCopy).toEqual(browser)
  })

  it('keeps the browser copy and outbox when its conflict backup cannot be stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await saveUserSettings(email, browser)
    await queuePendingSettings(email, browser)
    const hash = await sha256Hex(email)
    const original = Storage.prototype.setItem
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key.startsWith('vocalCalc:settingsBackup:')) throw new Error('quota exceeded')
      return original.call(this, key, value)
    })
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 2 }, choices: [] })
    const { result } = await synced()
    expect(result.current.settings).toEqual(browser)
    expect(clearPending).not.toHaveBeenCalled()
    expect((await loadPending(email)).settings.doc).toEqual(browser)
    expect(localStorage.getItem('vocalCalc:settingsImported:' + hash)).toBeNull()
    expect(await loadUserSettings(email)).toEqual(browser)
    write.mockRestore()
  })

  // Value: protects=a new device shows the account's saved settings and per-month choices, not an empty browser; fails_when=the hook keeps the browser copy or never exposes the saved choices; why_new=settings now live in the database; seam=settingsClient
  it('shows the saved copy and choices, and caches them in this browser', async () => {
    const choices = [{ month: '2026-11', kind: 'amount', key: 'Dana', value: 300 }]
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 4 }, choices })
    const { result } = await synced()
    expect(result.current.settings.default_message).toBe('saved on the server')
    expect(result.current.choices).toEqual(choices)
    expect((await loadUserSettings(email)).default_message).toBe('saved on the server')
    expect(importLocal).not.toHaveBeenCalled()
  })

  // Value: protects=the first sign-in after the upgrade moves this browser's setup to the account instead of starting empty; fails_when=an empty account is left empty or the per-month choices are left behind; why_new=one-time migration; seam=settingsClient
  it('uploads this browser to an empty account, choices included', async () => {
    await saveUserSettings(email, browser)
    await saveAmountOverride(email, '2026-11', 'Dana', 321)
    loadRemote.mockResolvedValue({ settings: null, choices: [] })
    importLocal.mockImplementation(async (_t, _o, settings, choices) => ({ imported: true, settings: { doc: settings, version: 1 }, choices }))
    const { result } = await synced()
    expect(importLocal).toHaveBeenCalledWith(token, email, expect.objectContaining({ default_message: 'from this browser' }), [{ month: '2026-11', kind: 'amount', key: 'Dana', value: 321 }], expect.any(AbortSignal))
    expect(result.current.settings.default_message).toBe('from this browser')
    expect(result.current.choices).toEqual([{ month: '2026-11', kind: 'amount', key: 'Dana', value: 321 }])
  })

  // Value: protects=when this browser and the account disagree, neither copy is lost and the teacher chooses; fails_when=the browser copy silently overwrites the account or is discarded; why_new=one-time migration; seam=settingsClient
  it('keeps a differing browser copy for the teacher to choose, and saves it on request', async () => {
    await saveUserSettings(email, browser)
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 2 }, choices: [] })
    const { result } = await synced()
    expect(result.current.settings.default_message).toBe('saved on the server')
    expect(result.current.localCopy.default_message).toBe('from this browser')
    expect(saveRemoteSettings).not.toHaveBeenCalled()

    await act(() => result.current.applyLocalCopy())
    expect(saveRemoteSettings).toHaveBeenCalledWith(token, email, expect.objectContaining({ default_message: 'from this browser' }), 2)
    expect(result.current.settings.default_message).toBe('from this browser')
    expect(result.current.localCopy).toBeNull()
  })

  // Value: protects=a browser copy can't clear the account's unacknowledged price rounding; fails_when=applyLocalCopy saves price_review null; why_new=account-level price review; seam=settingsClient
  it('keeps the account price review when saving this browser\'s copy', async () => {
    await saveUserSettings(email, browser)
    const review = { original: { default_prices: { regular: { 60: 100.666 } } }, changes: [{ path: ['default_prices', 'regular', '60'], from: 100.666, to: 100.67 }], reviewed: false }
    loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, price_review: review }, version: 2 }, choices: [] })
    const { result } = await synced()
    await act(() => result.current.applyLocalCopy())
    expect(saveRemoteSettings).toHaveBeenCalledWith(token, email, expect.objectContaining({ default_message: 'from this browser', price_review: review }), 2)
  })

  // Value: protects=an outdated tab or device can't overwrite newer settings, and saving again after the warning works; fails_when=a 409 is swallowed, the version isn't sent, or the newer copy isn't loaded; why_new=optimistic concurrency on settings; seam=settingsClient
  it('refuses an outdated save with a clear message, then saves against the newer copy', async () => {
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 3 }, choices: [] })
    const { result } = await synced()
    const newer = { ...savedDoc, default_message: 'changed on the phone' }
    saveRemoteSettings.mockRejectedValueOnce(Object.assign(new Error('Settings were changed on another device.'), { status: 409, body: { current: { doc: newer, version: 5 } } }))

    let error
    await act(async () => { error = await result.current.saveSettings({ ...savedDoc, default_prices: { a: 1 } }).catch(e => e) })
    expect(error.message).toBe(STALE_SAVE_MESSAGE)
    expect(result.current.settings.default_message).toBe('changed on the phone')

    await act(() => result.current.saveSettings({ ...result.current.settings, default_prices: { a: 1 } }))
    expect(saveRemoteSettings).toHaveBeenLastCalledWith(token, email, expect.objectContaining({ default_message: 'changed on the phone' }), 5)
  })

  // Value: protects=the app keeps working from this browser when the server can't be reached (offline, or a local Vite run without the API); fails_when=a failed sync blocks the app or saves go nowhere; why_new=settings now depend on the server; seam=settingsClient
  it('works from this browser when the server is unreachable', async () => {
    await saveUserSettings(email, browser)
    loadRemote.mockRejectedValue(new Error('offline'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result } = await synced()
    expect(result.current.settings.default_message).toBe('from this browser')
    expect(result.current.choices).toBeNull()
    await act(() => result.current.saveSettings({ ...browser, default_message: 'saved offline' }))
    expect(saveRemoteSettings).not.toHaveBeenCalled()
    expect((await loadUserSettings(email)).default_message).toBe('saved offline')
  })

  // Value: protects=a second browser's per-month choices survive its first sync instead of being replaced by the account's; fails_when=the browser's choices are never sent or are sent as overwrites; why_new=review finding #1; seam=settingsClient
  it("fills the account's gaps with a second browser's choices on its first sync", async () => {
    await saveAmountOverride(email, '2026-11', 'Noa', 150)
    const saved = [{ month: '2026-11', kind: 'amount', key: 'Dana', value: 300 }]
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 2 }, choices: saved })
    mergeRemoteChoices.mockImplementation(async (_t, _o, choices) => ({ skipped: 0, choices: [...saved, ...choices] }))
    const { result } = await synced()
    expect(mergeRemoteChoices).toHaveBeenCalledWith(token, email, [{ month: '2026-11', kind: 'amount', key: 'Noa', value: 150 }], false, expect.any(AbortSignal))
    expect(result.current.choices).toHaveLength(2)

    // Later syncs don't resend this browser's cache.
    mergeRemoteChoices.mockClear()
    await synced()
    expect(mergeRemoteChoices).not.toHaveBeenCalled()
  })

  // Value: protects=edits made while the server was unreachable reach the account on the next sync; fails_when=the next sync overwrites them with the server copy; why_new=review finding #2; seam=settingsClient
  it('sends offline edits on the next sync', async () => {
    loadRemote.mockResolvedValueOnce({ settings: { doc: savedDoc, version: 3 }, choices: [] })
    const first = await synced()
    first.unmount()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadRemote.mockRejectedValueOnce(new Error('offline'))
    const offline = await synced()
    await act(() => offline.result.current.saveSettings({ ...savedDoc, default_message: 'edited offline' }))
    await saveChoice(email, { kind: 'amount', month: '2026-11', key: 'Dana', value: 280 }, null)
    offline.unmount()

    loadRemote.mockResolvedValueOnce({ settings: { doc: savedDoc, version: 3 }, choices: [] })
    const { result } = await synced()
    expect(mergeRemoteChoices).toHaveBeenCalledWith(token, email, [expect.objectContaining({ month: '2026-11', kind: 'amount', key: 'Dana', value: 280, baseRevision: null, operationId: expect.any(String) })], true, expect.any(AbortSignal))
    expect(saveRemoteSettings).toHaveBeenCalledWith(token, email, expect.objectContaining({ default_message: 'edited offline' }), 3, expect.any(AbortSignal))
    expect(result.current.settings.default_message).toBe('edited offline')
    expect(result.current.localCopy).toBeNull()
    expect(await loadPending(email)).toEqual({ settings: null, choices: [] })
  })

  // Value: protects=an offline edit made on an outdated copy is offered to the teacher, and the offer survives a reload until she chooses; fails_when=the edit overwrites newer settings, is dropped, or the prompt disappears on reload; why_new=review findings #2 and #4; seam=settingsClient
  it('offers an outdated offline edit for the teacher to choose, across reloads', async () => {
    loadRemote.mockResolvedValueOnce({ settings: { doc: savedDoc, version: 3 }, choices: [] })
    ;(await synced()).unmount()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadRemote.mockRejectedValueOnce(new Error('offline'))
    const offline = await synced()
    await act(() => offline.result.current.saveSettings({ ...savedDoc, default_message: 'edited offline' }))
    offline.unmount()

    const newer = { ...savedDoc, default_message: 'changed on the phone' }
    loadRemote.mockResolvedValue({ settings: { doc: newer, version: 4 }, choices: [] })
    const second = await synced()
    expect(saveRemoteSettings).not.toHaveBeenCalled()
    expect(second.result.current.settings.default_message).toBe('changed on the phone')
    expect(second.result.current.localCopy.default_message).toBe('edited offline')
    second.unmount()

    const { result } = await synced()
    expect(result.current.localCopy.default_message).toBe('edited offline')
    await act(() => result.current.keepSavedCopy())
    expect(result.current.localCopy).toBeNull()
    expect((await synced()).result.current.localCopy).toBeNull()
  })

  // Value: protects=two quick saves from one tab both land, the second building on the first; fails_when=both are sent at the same version and the second is refused as "another device"; why_new=review finding #5; seam=settingsClient
  it('sends overlapping saves one after another, each on the latest copy', async () => {
    loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 1 }, choices: [] })
    const { result } = await synced()
    await act(() => Promise.all([
      result.current.saveSettings(latest => ({ ...latest, customer_details: { ...latest.customer_details, Dana: { phone: '1' } } })),
      result.current.saveSettings(latest => ({ ...latest, custom_prices: { ...latest.custom_prices, Gil: { 60: 1, 45: 1, 30: 1 } } })),
    ]))
    expect(saveRemoteSettings.mock.calls.map(call => call[3])).toEqual([1, 2])
    expect(result.current.settings.customer_details.Dana).toEqual({ phone: '1' })
    expect(result.current.settings.custom_prices.Gil).toEqual({ 60: 1, 45: 1, 30: 1 })
  })

  // Value: protects=a hung server or token refresh can't keep the app on the loading screen; fails_when=isReady waits forever; why_new=review finding #6; seam=settingsClient
  it('gives up on a sync that hangs and works from this browser', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await saveUserSettings(email, browser)
    loadRemote.mockReturnValue(new Promise(() => {}))
    const hook = renderHook(() => useUserSettings(email, token))
    await waitFor(() => expect(loadRemote).toHaveBeenCalled())
    expect(hook.result.current.isReady).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_TIMEOUT_MS + 10) })
    expect(hook.result.current.isReady).toBe(true)
    expect(hook.result.current.settings.default_message).toBe('from this browser')
    expect(hook.result.current.choices).toBeNull()
  })

  // Value: protects=a sync the server refuses is shown to the teacher instead of looking like being offline; fails_when=a 400 is only logged; why_new=review finding #3; seam=settingsClient
  it('shows a sync the server refuses', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadRemote.mockRejectedValue(Object.assign(new Error('Invalid settings.'), { status: 400 }))
    const { result } = await synced()
    expect(result.current.syncNotice).toMatch(/Invalid settings\./)
    expect(result.current.choices).toBeNull()
  })

  // Value: protects=entries the server left out of an import are reported, not silently lost; fails_when=skipped is ignored; why_new=review finding #3; seam=settingsClient
  it('reports old entries the server left out', async () => {
    await saveUserSettings(email, browser)
    loadRemote.mockResolvedValue({ settings: null, choices: [] })
    importLocal.mockImplementation(async (_t, _o, settings) => ({ imported: true, skipped: 2, settings: { doc: settings, version: 1 }, choices: [] }))
    const { result } = await synced()
    expect(result.current.syncNotice).toMatch(/^2 old entries/)
  })
})


it('serializes monthly choice writes and displays confirmed edits even if secondary cache writes fail', async () => {
  const row = { month: '2026-11', kind: 'amount', key: 'Dana' }
  loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 1 }, choices: [{ ...row, value: 100, revision: 1 }] })
  let confirm
  setRemoteChoice.mockImplementationOnce((_token, _owner, choice) => new Promise(resolve => {
    confirm = () => resolve({ operationId: choice.operationId, saved: true, choices: [{ ...row, value: choice.value, revision: 2 }] })
  }))
  setRemoteChoice.mockImplementationOnce(async (_token, _owner, choice) => ({
    operationId: choice.operationId, saved: true, choices: [{ ...row, value: choice.value, revision: 3 }],
  }))
  const { result } = await synced()
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage denied') })
  let first
  let second
  await act(async () => {
    first = result.current.saveInvoiceChoice({ ...row, value: 200 })
    second = result.current.saveInvoiceChoice({ ...row, value: 300 })
    await Promise.resolve()
  })
  expect(setRemoteChoice).toHaveBeenCalledTimes(1)
  await act(async () => {
    confirm()
    await Promise.all([first, second])
  })
  expect(setRemoteChoice.mock.calls.map(call => call[2].baseRevision)).toEqual([1, 2])
  expect(result.current.choices[0]).toMatchObject({ value: 300, revision: 3 })
  write.mockRestore()
})

it('hydrates settings from the server when browser reads are denied', async () => {
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage denied') })
  loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 1 }, choices: [] })
  const { result } = await synced()
  expect(result.current.settings).toEqual(savedDoc)
  read.mockRestore()
})

// Value: protects=an offline reload shows the edits waiting in the outbox; fails_when=the cached choices show without the queued ones; why_new=PR review; seam=payments outbox
it('shows queued monthly choices over the cached ones on an offline reload', async () => {
  await saveAmountOverride(email, '2026-11', 'Dana', 100)
  await saveAmountOverride(email, '2026-11', 'Noa', 50)
  await saveExcludedStudent(email, '2026-11', 'Gil', true)
  await queuePendingChoice(email, { month: '2026-11', kind: 'amount', key: 'Dana', value: 200, operationId: 'op-1', baseRevision: 1 })
  await queuePendingChoice(email, { month: '2026-11', kind: 'excluded', key: 'Gil', value: null, operationId: 'op-2', baseRevision: 1 })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  loadRemote.mockRejectedValue(new Error('offline'))
  const { result } = await synced()
  await waitFor(() => expect(result.current.choices).not.toBeNull())
  const shown = Object.fromEntries(result.current.choices.filter(c => c.value !== null).map(c => [`${c.kind}:${c.key}`, c.value]))
  expect(shown).toEqual({ 'amount:Dana': 200, 'amount:Noa': 50 })
})

// Value: protects=a late response with an older conflict list can't lift an invoice review block; fails_when=conflicts follow response arrival order; why_new=PR review; seam=settingsClient
it('keeps the newer conflict list when an older choice response arrives last', async () => {
  loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 1 }, choices: [], conflicts: [], conflictStamp: 1 })
  const conflict = { id: 7, month: '2026-11', kind: 'amount', key: 'Noa', value: 90 }
  let finishFirst
  setRemoteChoice.mockImplementationOnce((_t, _o, choice) => new Promise(resolve => {
    finishFirst = () => resolve({ operationId: choice.operationId, saved: true, choices: [{ ...choice, revision: 1 }], conflicts: [], conflictStamp: 2 })
  }))
  setRemoteChoice.mockImplementationOnce(async (_t, _o, choice) => ({ operationId: choice.operationId, saved: true, choices: [{ ...choice, revision: 1 }], conflicts: [conflict], conflictStamp: 4 }))
  const { result } = await synced()
  let first
  await act(async () => {
    first = result.current.saveInvoiceChoice({ month: '2026-11', kind: 'amount', key: 'Dana', value: 100 })
    await result.current.saveInvoiceChoice({ month: '2026-11', kind: 'amount', key: 'Gil', value: 120 })
  })
  expect(result.current.choiceConflicts).toEqual([conflict])
  await act(async () => { finishFirst(); await first })
  expect(result.current.choiceConflicts).toEqual([conflict])
})

// Value: protects=a queued choice the server refuses leaves the outbox and is reported instead of blocking every later sync; fails_when=the refusal is retried forever or silently dropped; why_new=PR review; seam=settingsClient
it('reports and drops a queued choice the server refuses', async () => {
  await queuePendingChoice(email, { month: '2026-11', kind: 'amount', key: 'Dana', value: 1_000_001, operationId: 'op-1', baseRevision: 1 })
  loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 1 }, choices: [], conflicts: [] })
  mergeRemoteChoices.mockImplementation(async (_t, _o, choices) => ({
    skipped: 0, choices: [], conflicts: [],
    acknowledgements: choices.map(row => ({ operationId: row.operationId, saved: false, refused: 'Invalid invoice choice.', choice: null })),
  }))
  const { result } = await synced()
  expect(result.current.syncNotice).toMatch(/1 monthly choice saved offline was refused and not saved: Invalid invoice choice\./)
  expect((await loadPending(email)).choices).toEqual([])
})

// Value: protects=an offline edit whose earlier edit hasn't synced yet is kept for the next sync, not dropped; fails_when=a deferred acknowledgement clears the outbox; why_new=deferred choice operations; seam=settingsClient
it('keeps a deferred queued choice for the next sync', async () => {
  await queuePendingChoice(email, { month: '2026-11', kind: 'amount', key: 'Dana', value: 150, operationId: 'op-2', baseRevision: 1, previousOperationId: 'op-1' })
  loadRemote.mockResolvedValue({ settings: { doc: savedDoc, version: 1 }, choices: [], conflicts: [] })
  mergeRemoteChoices.mockImplementation(async (_t, _o, choices) => ({
    skipped: 0, choices: [], conflicts: [],
    acknowledgements: choices.map(row => ({ operationId: row.operationId, saved: false, deferred: true, choice: null })),
  }))
  const { result } = await synced()
  expect(result.current.syncNotice).toMatch(/1 monthly choice is waiting for an earlier edit to sync/)
  expect((await loadPending(email)).choices.map(row => row.operationId)).toEqual(['op-2'])
})

// Value: protects=a price review recorded on the account shows in a browser that never imported, and acknowledging clears it on the account; fails_when=the review lives only in the importing browser; why_new=PR review; seam=settingsClient
it('shows the account’s price review and clears it on acknowledgement', async () => {
  const review = { original: { custom_prices: { Dana: { 60: 100.125 } } }, changes: [{ path: ['custom_prices', 'Dana', '60'], from: 100.125, to: 100.13 }], reviewed: false }
  loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, price_review: review }, version: 2 }, choices: [], conflicts: [] })
  const { result } = await synced()
  expect(result.current.priceReview).toEqual(review)
  acknowledgeRemotePriceReview.mockResolvedValue({ doc: { ...savedDoc, price_review: null }, version: 3 })
  await act(() => result.current.acknowledgePrices())
  expect(acknowledgeRemotePriceReview).toHaveBeenCalledWith(token, email, review)
  expect(saveRemoteSettings).not.toHaveBeenCalled()
  expect(result.current.priceReview).toBeNull()
  // The cleared review is cached for an offline reload.
  await waitFor(async () => expect((await loadUserSettings(email)).price_review).toBeNull())
})

// Value: protects=a review that changed on another device is shown again instead of being acknowledged unseen; fails_when=a 409 is swallowed or the newer review isn't loaded; why_new=dedicated acknowledgement action; seam=settingsClient
it('keeps a newer copy another tab cached while the acknowledgement was in flight', async () => {
  const review = { changes: [], reviewed: false }
  loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, price_review: review }, version: 2 }, choices: [], conflicts: [] })
  const { result } = await synced()
  const newer = { ...savedDoc, default_message: 'other tab synced' }
  acknowledgeRemotePriceReview.mockImplementationOnce(async () => {
    await rememberSettingsVersion(email, 4, undefined, newer)
    await saveUserSettings(email, newer)
    return { doc: savedDoc, version: 3, cleared: true }
  })
  await act(() => result.current.acknowledgePrices())
  expect(result.current.priceReview).toBeNull()
  expect((await loadUserSettings(email)).default_message).toBe('other tab synced')
})

it('loads the newer review when the acknowledged one changed', async () => {
  const review = { original: { custom_prices: { Dana: { 60: 100.125 } } }, changes: [{ path: ['custom_prices', 'Dana', '60'], from: 100.125, to: 100.13 }], reviewed: false }
  const newer = { ...review, changes: [...review.changes, { path: ['custom_prices', 'Noa', '60'], from: 90.005, to: 90.01 }] }
  loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, price_review: review }, version: 2 }, choices: [], conflicts: [] })
  const { result } = await synced()
  acknowledgeRemotePriceReview.mockRejectedValue(Object.assign(new Error('The price changes to review have changed. Review them again.'), { status: 409, body: { current: { doc: { ...savedDoc, price_review: newer }, version: 3 } } }))
  let error
  await act(async () => { error = await result.current.acknowledgePrices().catch(e => e) })
  expect(error.message).toMatch(/changed/)
  expect(result.current.priceReview).toEqual(newer)
  await waitFor(async () => expect((await loadUserSettings(email)).price_review).toEqual(newer))
})

it('keeps a newer adopted review while reconciling a queued edit from an older acknowledgement', async () => {
  const review = { changes: [], reviewed: false }
  const initial = { ...savedDoc, price_review: review }
  const newerReview = { changes: [{ path: ['custom_prices', 'Dana', '60'], from: 100.125, to: 100.13 }], reviewed: false }
  const newer = { doc: { ...savedDoc, custom_prices: { Dana: { 60: 100.13 } }, price_review: newerReview }, version: 4 }
  loadRemote.mockResolvedValueOnce({ settings: { doc: initial, version: 2 }, choices: [] })
  const { result } = await synced()
  const acknowledgement = deferred()
  acknowledgeRemotePriceReview.mockReturnValueOnce(acknowledgement.promise)
  let run
  act(() => { run = result.current.acknowledgePrices() })
  await waitFor(() => expect(acknowledgeRemotePriceReview).toHaveBeenCalled())

  await queuePendingSettings(email, { ...initial, default_message: 'queued edit' }, undefined, { version: 2, doc: initial })
  setRemoteChoice.mockImplementationOnce(async (_t, _o, choice) => ({
    operationId: choice.operationId, saved: true, choices: [], settings: newer,
  }))
  await act(() => result.current.saveInvoiceChoice({ month: '2026-11', kind: 'amount', key: 'Dana', value: 100 }))
  expect(result.current.priceReview).toEqual(newerReview)
  await waitFor(async () => expect((await loadUserSettings(email)).price_review).toEqual(newerReview))

  const retry = deferred()
  loadRemote.mockReturnValueOnce(retry.promise)
  await act(async () => {
    acknowledgement.resolve({ doc: savedDoc, version: 3, cleared: true })
    await run
  })
  expect(result.current.priceReview).toEqual(newerReview)
  expect(result.current.settings).toEqual(newer.doc)
  expect((await loadUserSettings(email)).price_review).toEqual(newerReview)
  expect((await loadPending(email)).settings).toMatchObject({ baseVersion: 3, doc: { default_message: 'queued edit', price_review: null } })

  await act(async () => { retry.resolve({ settings: newer, choices: [] }) })
  await waitFor(() => expect(result.current.settings).toMatchObject({ default_message: 'queued edit', price_review: newerReview }))
  expect((await loadPending(email)).settings).toBeNull()
})

/**
 * Synced with an account review, then an edit queued offline.
 * @param {boolean} legacy Whether the queued edit has no base copy.
 * @returns {Promise<object>} The hook and the account copy.
 */
async function queuedUnderReview(legacy) {
  const review = { changes: [{ path: ['custom_prices', 'Dana', '60'], from: 100.125, to: 100.13 }], reviewed: false }
  const initial = { ...savedDoc, price_review: review }
  loadRemote.mockResolvedValue({ settings: { doc: initial, version: 2 }, choices: [] })
  const hook = await synced()
  saveRemoteSettings.mockRejectedValueOnce(new Error('offline'))
  await act(() => hook.result.current.saveSettings(s => ({ ...s, default_message: 'queued message' })))
  if (legacy) {
    const key = 'vocalCalc:settingsPending:' + await sha256Hex(email)
    const stored = JSON.parse(localStorage.getItem(key))
    delete stored.settings.baseDoc
    localStorage.setItem(key, JSON.stringify(stored))
  }
  return { hook, review, initial }
}

it.each([false, true])('moves a queued edit onto the acknowledgement and sends it (legacy base: %s)', async legacy => {
  const { hook, initial } = await queuedUnderReview(legacy)
  const returned = { doc: { ...initial, price_review: null }, version: 3, cleared: true }
  acknowledgeRemotePriceReview.mockImplementationOnce(async () => {
    loadRemote.mockResolvedValue({ settings: returned, choices: [] })
    return returned
  })
  await act(() => hook.result.current.acknowledgePrices())
  await waitFor(() => expect(saveRemoteSettings).toHaveBeenCalledTimes(2))
  expect(saveRemoteSettings).toHaveBeenLastCalledWith(token, email, expect.objectContaining({ default_message: 'queued message', price_review: null }), 3, expect.anything())
  await waitFor(async () => expect((await loadPending(email)).settings).toBeNull())
  await waitFor(() => expect(hook.result.current.settings).toEqual(expect.objectContaining({ default_message: 'queued message', price_review: null })))
  expect(hook.result.current.localCopy).toBeNull()
  expect(hook.result.current.priceReview).toBeNull()
})

it('keeps the moved queued edit and cleared review across an offline reload', async () => {
  const { hook, initial } = await queuedUnderReview(false)
  const returned = { doc: { ...initial, price_review: null }, version: 3, cleared: true }
  acknowledgeRemotePriceReview.mockImplementationOnce(async () => {
    loadRemote.mockRejectedValue(new Error('offline'))
    return returned
  })
  await act(() => hook.result.current.acknowledgePrices())
  const moved = { doc: expect.objectContaining({ default_message: 'queued message', price_review: null }), baseVersion: 3, baseDoc: returned.doc }
  expect((await loadPending(email)).settings).toEqual(moved)
  // A later offline edit queues against the moved base, not the old one.
  await waitFor(() => expect(hook.result.current.syncNotice).toBeTruthy())
  await act(() => hook.result.current.saveSettings(s => ({ ...s, preview_image: 'second edit' })))
  expect((await loadPending(email)).settings).toEqual({ ...moved, doc: expect.objectContaining({ default_message: 'queued message', preview_image: 'second edit', price_review: null }) })
  hook.unmount()
  const reloaded = await synced()
  expect(reloaded.result.current.settings).toEqual(expect.objectContaining({ default_message: 'queued message', preview_image: 'second edit', price_review: null }))
  expect(reloaded.result.current.priceReview).toBeNull()
  await act(() => reloaded.result.current.saveSettings(s => ({ ...s, default_invoice_description: 'after reload' })))
  expect((await loadPending(email)).settings).toEqual(expect.objectContaining({ baseVersion: 3, baseDoc: returned.doc }))
})

it('leaves a legacy queued edit for normal sync when another device already cleared the review', async () => {
  const { hook, initial } = await queuedUnderReview(true)
  const before = await loadPending(email)
  // Not cleared by this call: version 3 may hold another device's save too.
  const current = { doc: { ...initial, default_message: 'remote edit', price_review: null }, version: 3 }
  acknowledgeRemotePriceReview.mockImplementationOnce(async () => {
    loadRemote.mockResolvedValue({ settings: current, choices: [] })
    return current
  })
  await act(() => hook.result.current.acknowledgePrices())
  expect(await loadPending(email)).toEqual(before)
  await waitFor(() => expect(hook.result.current.localCopy?.default_message).toBe('queued message'))
  expect(hook.result.current.settings.default_message).toBe('remote edit')
  expect(saveRemoteSettings).toHaveBeenCalledTimes(1)
})

it.each([false, true])('leaves a queued edit for normal sync when the acknowledgement conflicts (legacy base: %s)', async legacy => {
  const { hook, review, initial } = await queuedUnderReview(legacy)
  const before = await loadPending(email)
  const nextReview = { ...review, changes: [] }
  const current = { doc: { ...initial, default_message: 'remote edit', price_review: nextReview }, version: 3 }
  acknowledgeRemotePriceReview.mockImplementationOnce(async () => {
    loadRemote.mockResolvedValue({ settings: current, choices: [] })
    throw Object.assign(new Error('Review changed'), { status: 409, body: { current } })
  })
  let failure
  await act(async () => { failure = await hook.result.current.acknowledgePrices().catch(e => e) })
  expect(failure?.status).toBe(409)
  expect(await loadPending(email)).toEqual(before)
  await waitFor(() => expect(hook.result.current.localCopy?.default_message).toBe('queued message'))
  expect(hook.result.current.settings.default_message).toBe('remote edit')
  expect(hook.result.current.priceReview).toEqual(nextReview)
  expect(saveRemoteSettings).toHaveBeenCalledTimes(1)
})

it('does not write queued edits during acknowledgement even if storage writes are denied', async () => {
  const review = { changes: [], reviewed: false }
  loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, price_review: review }, version: 2 }, choices: [] })
  const { result } = await synced()
  saveRemoteSettings.mockRejectedValueOnce(new Error('offline'))
  await act(() => result.current.saveSettings(s => ({ ...s, default_message: 'keep me' })))
  const pending = await loadPending(email)
  const setItem = Storage.prototype.setItem
  const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
    if (key.startsWith('vocalCalc:settingsPending:')) throw new Error('storage denied')
    return setItem.call(this, key, value)
  })
  acknowledgeRemotePriceReview.mockResolvedValueOnce({ doc: savedDoc, version: 3 })
  let failure
  try {
    await act(async () => { failure = await result.current.acknowledgePrices().catch(e => e) })
    expect(failure).toBeUndefined()
    expect(result.current.settings.default_message).toBe('keep me')
    expect(await loadPending(email)).toEqual(pending)
    expect((await loadUserSettings(email)).default_message).toBe('keep me')
  } finally { denied.mockRestore() }
})

it('ignores a price acknowledgement that completes after switching accounts', async () => {
  const review = { changes: [], reviewed: false }
  loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, price_review: review }, version: 2 }, choices: [] })
  const hook = renderHook(({ owner }) => useUserSettings(owner, token), { initialProps: { owner: email } })
  await waitFor(() => expect(hook.result.current.isReady).toBe(true))
  let finish
  acknowledgeRemotePriceReview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  let acknowledgment
  act(() => { acknowledgment = hook.result.current.acknowledgePrices() })
  await waitFor(() => expect(finish).toBeTruthy())
  loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, default_message: 'other account' }, version: 1 }, choices: [] })
  hook.rerender({ owner: 'other@example.com' })
  await waitFor(() => expect(hook.result.current.settings.default_message).toBe('other account'))
  await act(async () => { finish({ doc: savedDoc, version: 3 }); await acknowledgment })
  expect(hook.result.current.settings.default_message).toBe('other account')
})

it('price acknowledgement leaves conflicting edits for normal sync to review', async () => {
  const review = { changes: [], reviewed: false }
  const initial = { ...savedDoc, price_review: review }
  loadRemote.mockResolvedValue({ settings: { doc: initial, version: 2 }, choices: [] })
  const { result } = await synced()
  saveRemoteSettings.mockRejectedValueOnce(new Error('offline'))
  await act(() => result.current.saveSettings(s => ({ ...s, default_message: 'local change' })))
  const pending = await loadPending(email)
  const remote = { doc: { ...savedDoc, default_message: 'remote change' }, version: 4 }
  acknowledgeRemotePriceReview.mockResolvedValueOnce(remote)
  await act(() => result.current.acknowledgePrices())
  expect(await loadPending(email)).toEqual(pending)
  loadRemote.mockResolvedValue({ settings: remote, choices: [] })
  await act(() => result.current.retrySync())
  await waitFor(() => expect(result.current.localCopy?.default_message).toBe('local change'))
  expect(result.current.settings.default_message).toBe('remote change')
  expect(saveRemoteSettings).toHaveBeenCalledTimes(1)
})

it.each([false, true])('keeps a newer other-tab outbox and its rounded-price review (conflict: %s)', async conflict => {
  const accountReview = { changes: [], reviewed: false }
  loadRemote.mockResolvedValue({ settings: { doc: { ...savedDoc, price_review: accountReview }, version: 2 }, choices: [] })
  const { result } = await synced()
  saveRemoteSettings.mockRejectedValueOnce(new Error('offline'))
  await act(() => result.current.saveSettings(s => ({ ...s, default_message: 'local change' })))
  const roundedReview = { changes: [{ path: ['custom_prices', 'Dana', '60'], from: 100.666, to: 100.67 }], reviewed: false }
  let newer
  acknowledgeRemotePriceReview.mockImplementationOnce(async () => {
    const pending = (await loadPending(email)).settings
    const doc = { ...pending.doc, preview_image: 'other tab', custom_prices: { Dana: { 60: 100.67 } }, price_review: roundedReview }
    await queuePendingSettings(email, doc, undefined, { version: pending.baseVersion, doc: pending.baseDoc })
    await saveUserSettings(email, doc)
    newer = await loadPending(email)
    // The sync that follows can't reach the account, so the outbox stays.
    loadRemote.mockRejectedValue(new Error('offline'))
    if (conflict) throw Object.assign(new Error('changed'), { status: 409, body: { current: { doc: { ...savedDoc, price_review: accountReview }, version: 3 } } })
    return { doc: savedDoc, version: 3, cleared: true }
  })
  await act(async () => { await result.current.acknowledgePrices().catch(() => {}) })
  // Moved onto the acknowledgement intact, rounded-price review included.
  expect(await loadPending(email)).toEqual(conflict ? newer
    : { ...newer, settings: { ...newer.settings, baseVersion: 3, baseDoc: savedDoc } })
  expect((await loadUserSettings(email)).preview_image).toBe('other tab')
  expect(result.current.settings.preview_image).toBe('other tab')
  expect(result.current.priceReview.changes).toEqual(roundedReview.changes)
  if (!conflict) await expect(result.current.acknowledgePrices()).rejects.toThrow(/Sync the queued price changes/)
})
