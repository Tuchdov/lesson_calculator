import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useBilling } from '../../src/hooks/useBilling.js'
import { billingRequest } from '../../src/lib/billingClient.js'
import { loadLegacyPaymentLinks, pruneImportedPaymentLinks, removeUnimportableLinks } from '../../src/lib/payments.js'
import { sha256Hex } from '../../src/lib/userSettings.js'

vi.mock('../../src/lib/billingClient.js', () => ({ billingRequest: vi.fn() }))
vi.mock('../../src/lib/payments.js', () => ({ loadLegacyPaymentLinks: vi.fn(), pruneImportedPaymentLinks: vi.fn(), removeUnimportableLinks: vi.fn() }))
const token = async () => 'test-token'
const snapshot = month => ({ month, students: [], mode: 'shadow' })
function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

beforeEach(() => { vi.clearAllMocks(); loadLegacyPaymentLinks.mockResolvedValue({}); pruneImportedPaymentLinks.mockResolvedValue({}) })

describe('useBilling', () => {
  it('ignores an older month response after switching months', async () => {
    const old = deferred()
    billingRequest.mockImplementation((_token, path) => path.includes('2026-08') ? old.promise : Promise.resolve(snapshot('2026-09')))
    const { result, rerender } = renderHook(({ month }) => useBilling(token, 'teacher@example.com', month), { initialProps: { month: '2026-08' } })
    await waitFor(() => expect(billingRequest).toHaveBeenCalled())
    rerender({ month: '2026-09' })
    await waitFor(() => expect(result.current.data?.month).toBe('2026-09'))
    await act(async () => { old.resolve(snapshot('2026-08')) })
    expect(result.current.data.month).toBe('2026-09')
  })

  it('keeps the prior user snapshot hidden when identity changes', async () => {
    billingRequest.mockResolvedValue(snapshot('2026-08'))
    const { result, rerender } = renderHook(({ owner }) => useBilling(token, owner, '2026-08'), { initialProps: { owner: 'teacher@example.com' } })
    await waitFor(() => expect(result.current.data).toBeTruthy())
    billingRequest.mockReturnValue(new Promise(() => {}))
    rerender({ owner: 'another@example.com' })
    expect(result.current.data).toBeNull()
  })

  it('never imports or prunes a previous account after its local read completes late', async () => {
    const old = deferred()
    loadLegacyPaymentLinks.mockImplementation(owner => owner === 'old@example.com' ? old.promise : Promise.resolve({}))
    billingRequest.mockResolvedValue(snapshot('2026-08'))
    const { result, rerender } = renderHook(({ owner }) => useBilling(token, owner, '2026-08'), { initialProps: { owner: 'old@example.com' } })
    await waitFor(() => expect(loadLegacyPaymentLinks).toHaveBeenCalledWith('old@example.com'))
    rerender({ owner: 'teacher@example.com' })
    await waitFor(() => expect(result.current.data).toBeTruthy())
    await act(async () => { old.resolve({ '2026-07:Old Private Student': { link: 'https://pay.example/private', amount: 100 } }) })
    expect(billingRequest.mock.calls.some(call => call[2]?.entries?.some(entry => entry.student === 'Old Private Student'))).toBe(false)
    expect(pruneImportedPaymentLinks.mock.calls.some(call => call[0] === 'old@example.com')).toBe(false)
  })

  it('keeps the last snapshot available on a failed refresh and refreshes when the window receives focus', async () => {
    billingRequest.mockResolvedValue(snapshot('2026-08'))
    const { result } = renderHook(() => useBilling(token, 'teacher@example.com', '2026-08'))
    await waitFor(() => expect(result.current.data).toBeTruthy())
    billingRequest.mockRejectedValueOnce(new Error('Billing is unavailable'))
    act(() => window.dispatchEvent(new Event('focus')))
    await waitFor(() => expect(result.current.error).toBe('Billing is unavailable'))
    expect(result.current.data.month).toBe('2026-08')
  })

  it('imports historical links before reading balances, without deleting browser data', async () => {
    loadLegacyPaymentLinks.mockResolvedValue({ '2026-07:Alice Smith': { link: 'https://pay.example/old', amount: 487.5 } })
    billingRequest.mockResolvedValue(snapshot('2026-08'))
    const { result } = renderHook(() => useBilling(token, 'teacher@example.com', '2026-08'))
    await waitFor(() => expect(result.current.data).toBeTruthy())
    expect(billingRequest.mock.calls[0][2]).toEqual({ action: 'importLegacy', month: '2026-08', entries: [{ month: '2026-07', student: 'Alice Smith', link: 'https://pay.example/old', amountAgorot: 48750 }] })
    expect(billingRequest.mock.calls[1][1]).toBe('/api/billing?month=2026-08')
  })
})

it('ignores a detached refresh callback after the selected month changes', async () => {
  const september = deferred()
  billingRequest.mockImplementation((_token, path) => path.includes('2026-09') ? september.promise : Promise.resolve(snapshot('2026-08')))
  const { result, rerender } = renderHook(({ month }) => useBilling(token, 'teacher@example.com', month), { initialProps: { month: '2026-08' } })
  await waitFor(() => expect(result.current.data?.month).toBe('2026-08'))
  const refreshFromOldMonth = result.current.refresh
  rerender({ month: '2026-09' })
  await waitFor(() => expect(billingRequest.mock.calls.some(call => call[1].includes('2026-09'))).toBe(true))
  await act(() => refreshFromOldMonth())
  await act(async () => september.resolve(snapshot('2026-09')))
  expect(result.current.data.month).toBe('2026-09')
})

it('keeps browser history on an invalid acknowledgement and loads the server ledger', async () => {
  loadLegacyPaymentLinks.mockResolvedValue({ '2026-01:Old Student': { link: 'https://pay.example/old', amount: 123 } })
  billingRequest.mockImplementation((_token, _path, body) => Promise.resolve(body ? { imported: 1, entryIds: ['wrong-id'] } : snapshot('2026-08')))
  const { result } = renderHook(() => useBilling(token, 'teacher@example.com', '2026-08'))
  await waitFor(() => expect(result.current.data?.month).toBe('2026-08'))
  expect(result.current.importError).toMatch(/unconfirmed/)
  expect(result.current.importUnconfirmed).toBe(true)
  expect(pruneImportedPaymentLinks).not.toHaveBeenCalled()
})

it('a prune-only failure warns without blocking new links', async () => {
  loadLegacyPaymentLinks.mockResolvedValue({ '2026-01:Old Student': { link: 'https://pay.example/old', amount: 123 } })
  pruneImportedPaymentLinks.mockRejectedValue(new Error('storage blocked'))
  billingRequest.mockImplementation(async (_token, _path, body) => body
    ? { imported: 1, entryIds: body.entries.length ? [await sha256Hex(JSON.stringify(['teacher@example.com', 'Old Student', '2026-01', 'https://pay.example/old', 12300]))] : [] }
    : snapshot('2026-08'))
  const { result } = renderHook(() => useBilling(token, 'teacher@example.com', '2026-08'))
  await waitFor(() => expect(result.current.data?.month).toBe('2026-08'))
  expect(result.current.importError).toMatch(/could not be cleared/)
  expect(result.current.importUnconfirmed).toBe(false)
})

it('does not show one account’s import warning under another account', async () => {
  loadLegacyPaymentLinks.mockImplementation(async owner => owner === 'a@example.com' ? { '2026-01:Old Student': { link: 'https://pay.example/old', amount: 123 } } : {})
  billingRequest.mockImplementation((_token, _path, body) => Promise.resolve(body ? { imported: 0 } : snapshot('2026-08')))
  const { result, rerender } = renderHook(({ owner }) => useBilling(token, owner, '2026-08'), { initialProps: { owner: 'a@example.com' } })
  await waitFor(() => expect(result.current.importUnconfirmed).toBe(true))
  billingRequest.mockRejectedValue(new Error('offline'))
  rerender({ owner: 'b@example.com' })
  await waitFor(() => expect(result.current.error).toBe('offline'))
  expect(result.current.importError).toBeNull()
  expect(result.current.importUnconfirmed).toBe(false)
})

it('unreadable browser storage warns without blocking new links', async () => {
  loadLegacyPaymentLinks.mockRejectedValue(new Error('Historical link storage is unreadable.'))
  billingRequest.mockImplementation((_token, _path, body) => Promise.resolve(body ? { imported: 0 } : snapshot('2026-08')))
  const { result } = renderHook(() => useBilling(token, 'teacher@example.com', '2026-08'))
  await waitFor(() => expect(result.current.data?.month).toBe('2026-08'))
  expect(result.current.importError).toMatch(/could not be read/)
  expect(result.current.importUnconfirmed).toBe(false)
  expect(billingRequest).not.toHaveBeenCalledWith(expect.anything(), '/api/billing', expect.objectContaining({ action: 'importLegacy' }), expect.anything())
})

it('imports historical links the server accepts and keeps warning about the ones it skipped', async () => {
  const old = '2026-01:Old Student'
  const bad = '2026-02:Old Student'
  loadLegacyPaymentLinks.mockResolvedValue({ [old]: { link: 'https://pay.example/old', amount: 123 }, [bad]: { link: 'https://pay.example/bad', amount: 250.005 } })
  pruneImportedPaymentLinks.mockResolvedValue({})
  billingRequest.mockImplementation(async (_token, _path, body) => body
    ? { imported: 1, skipped: [1], entryIds: [await sha256Hex(JSON.stringify(['teacher@example.com', 'Old Student', '2026-01', 'https://pay.example/old', 12300])), null] }
    : snapshot('2026-08'))
  const { result } = renderHook(() => useBilling(token, 'teacher@example.com', '2026-08'))
  await waitFor(() => expect(result.current.data?.month).toBe('2026-08'))
  expect(billingRequest.mock.calls[0][2].entries[1]).toEqual(expect.objectContaining({ month: '2026-02', amountAgorot: null }))
  expect(result.current.importWarning).toMatch(/could not import: 2026-02 Old Student/)
  expect(result.current.importUnconfirmed).toBe(false)
  expect(pruneImportedPaymentLinks).toHaveBeenCalledWith('teacher@example.com', { [old]: { link: 'https://pay.example/old', amount: 123 } })
  // A later refresh skips the import but keeps the warning until dismissed.
  await act(() => result.current.refresh())
  expect(billingRequest).toHaveBeenCalledTimes(3)
  expect(result.current.importWarning).toMatch(/could not import/)
  removeUnimportableLinks.mockResolvedValue({})
  await act(() => result.current.dismissImportWarning())
  expect(removeUnimportableLinks).toHaveBeenCalledWith('teacher@example.com', { [bad]: { link: 'https://pay.example/bad', amount: 250.005 } })
  expect(result.current.importWarning).toBeNull()
})
