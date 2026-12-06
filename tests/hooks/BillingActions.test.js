import { createElement } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { BillingActions } from '../../src/components/BillingActions.jsx'

it.each([
  ['recordManual', 'Mark paid', 50000],
  ['openingBalance', 'Record reviewed opening balance', 0],
  ['adjustInvoice', 'Adjust saved charge', 30000],
  ['closeRequest', 'Record closure checked in Grow', undefined],
  ['reversePayment', 'Correct a payment', 10000],
])('%s submits the revision reviewed when the form opened', async (action, button, amountAgorot) => {
  const student = {
    id: 'student123', revision: 2, remainingAgorot: 50000, hold: null, legacy: [], pending: [],
    invoices: [{ id: 'invoice123', month: '2026-08', chargeAgorot: 30000 }],
    payments: [{ id: 'payment123', source: 'bank', netAgorot: 10000, creditAgorot: 0 }],
    request: { id: 'request123', state: 'ready', reusable: true },
  }
  const billing = { data: { month: '2026-08' }, action: vi.fn().mockResolvedValue({}), refresh: vi.fn() }
  const { rerender } = render(createElement(BillingActions, { student, billing, previewCharge: 30000 }))
  fireEvent.click(screen.getByText(button))
  fireEvent.change(screen.getByLabelText('Evidence / reason'), { target: { value: 'Verified against bank records' } })

  // Returning from the bank/Grow tab refreshes the ledger while the form stays open.
  rerender(createElement(BillingActions, { student: { ...student, revision: 3, remainingAgorot: 10000 }, billing, previewCharge: 10000 }))
  fireEvent.click(screen.getByText('Save checked record'))
  await waitFor(() => expect(billing.action).toHaveBeenCalledOnce())
  expect(billing.action).toHaveBeenCalledWith(action, expect.objectContaining({ studentId: student.id, revision: 2, evidence: 'Verified against bank records' }))
  if (amountAgorot !== undefined) expect(billing.action.mock.calls[0][1][action === 'adjustInvoice' ? 'chargeAgorot' : 'amountAgorot']).toBe(amountAgorot)

  await waitFor(() => expect(screen.queryByText('Save checked record')).toBeNull())
  fireEvent.click(screen.getByText(button))
  fireEvent.change(screen.getByLabelText('Evidence / reason'), { target: { value: 'Reviewed refreshed bank records' } })
  fireEvent.click(screen.getByText('Save checked record'))
  await waitFor(() => expect(billing.action).toHaveBeenCalledTimes(2))
  expect(billing.action.mock.calls[1][1].revision).toBe(3)
})

const reviewed = {
  id: 'student123', revision: 2, remainingAgorot: 30000, hold: null, legacy: [], pending: [], invoices: [], payments: [],
}
function openManual(billing, student = reviewed) {
  const view = render(createElement(BillingActions, { student, billing, previewCharge: 0 }))
  fireEvent.click(screen.getByText('Mark paid'))
  fireEvent.change(screen.getByLabelText('Evidence / reason'), { target: { value: 'Verified against bank records' } })
  return view
}

it('keeps a save with an unknown outcome fixed, so a retry replays the same action', async () => {
  const billing = { data: { month: '2026-08' }, action: vi.fn().mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValue({}), refresh: vi.fn() }
  openManual(billing)
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/may already be recorded/)
  expect(screen.getByLabelText('Amount (₪)').disabled).toBe(true)
  expect(screen.getByLabelText('Evidence / reason').disabled).toBe(true)
  fireEvent.click(screen.getByText('Save checked record'))
  await waitFor(() => expect(billing.action).toHaveBeenCalledTimes(2))
  expect(billing.action.mock.calls[1][1]).toEqual(billing.action.mock.calls[0][1])
})

it('reopens a refused form with a new action and the refreshed balance', async () => {
  const billing = { data: { month: '2026-08' }, action: vi.fn().mockRejectedValueOnce(Object.assign(new Error('Billing changed.'), { status: 409 })).mockResolvedValue({}), refresh: vi.fn() }
  const { rerender } = openManual(billing)
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/reopen with them/)
  rerender(createElement(BillingActions, { student: { ...reviewed, revision: 3, remainingAgorot: 20000 }, billing, previewCharge: 0 }))
  fireEvent.click(screen.getByText(/reopen with them/))
  expect(screen.getByLabelText('Amount (₪)').value).toBe('200.00')
  expect(screen.getByLabelText('Evidence / reason').value).toBe('')
  fireEvent.change(screen.getByLabelText('Evidence / reason'), { target: { value: 'Rechecked bank records' } })
  fireEvent.click(screen.getByText('Save checked record'))
  await waitFor(() => expect(billing.action).toHaveBeenCalledTimes(2))
  const [first, second] = billing.action.mock.calls.map(call => call[1])
  expect(second.actionId).not.toBe(first.actionId)
  expect(second).toEqual(expect.objectContaining({ revision: 3, amountAgorot: 20000 }))
})

it('a save that never left the browser stays editable', async () => {
  const billing = { data: { month: '2026-08' }, action: vi.fn().mockRejectedValueOnce(Object.assign(new Error('The account or month changed. Open the action again.'), { notSent: true })), refresh: vi.fn() }
  openManual(billing)
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/account or month changed/)
  expect(screen.getByLabelText('Amount (₪)').disabled).toBe(false)
  expect(screen.queryByText(/may already be recorded/)).toBeNull()
})

it('an amount refused in the browser stays editable', async () => {
  const billing = { data: { month: '2026-08' }, action: vi.fn().mockResolvedValue({}), refresh: vi.fn() }
  openManual(billing)
  fireEvent.change(screen.getByLabelText('Amount (₪)'), { target: { value: '5000000' } })
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/Amount is too large/)
  expect(billing.action).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Amount (₪)').disabled).toBe(false)
  expect(screen.queryByText(/may already be recorded/)).toBeNull()
})

it('cancelling a possibly applied save asks first while the records can\'t be refreshed', async () => {
  const billing = { data: { month: '2026-08' }, action: vi.fn().mockRejectedValueOnce(new Error('Failed to fetch')), refresh: vi.fn() }
  const { rerender } = openManual(billing)
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/may already be recorded/)
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  rerender(createElement(BillingActions, { student: reviewed, billing: { ...billing, error: 'offline' }, previewCharge: 0 }))
  fireEvent.click(screen.getByText('Cancel'))
  expect(confirm).toHaveBeenCalledOnce()
  expect(screen.getByText('Save checked record')).toBeTruthy()
  rerender(createElement(BillingActions, { student: reviewed, billing, previewCharge: 0 }))
  fireEvent.click(screen.getByText('Cancel'))
  expect(confirm).toHaveBeenCalledOnce()
  expect(screen.queryByText('Save checked record')).toBeNull()
  confirm.mockRestore()
})

it.each([
  { status: 401 },
  { status: 409 },
  { notSent: true },
])('keeps an uncertain save fixed after a failed retry (%j)', async failure => {
  const billing = {
    data: { month: '2026-08' }, refresh: vi.fn(),
    action: vi.fn().mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(Object.assign(new Error('Retry failed'), failure))
      .mockResolvedValue({}),
  }
  openManual(billing)
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/may already be recorded/)
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/Retry failed/)
  expect(screen.getByLabelText('Amount (₪)').disabled).toBe(true)
  expect(screen.getByLabelText('Evidence / reason').disabled).toBe(true)
  expect(screen.queryByText(/reopen with them/)).toBeNull()
  fireEvent.click(screen.getByText('Save checked record'))
  await waitFor(() => expect(billing.action).toHaveBeenCalledTimes(3))
  expect(billing.action.mock.calls[2][1]).toEqual(billing.action.mock.calls[0][1])
})

it('treats a request timeout as an uncertain save', async () => {
  const billing = {
    data: { month: '2026-08' }, refresh: vi.fn(),
    action: vi.fn().mockRejectedValue(Object.assign(new Error('Request timed out'), { status: 408 })),
  }
  openManual(billing)
  fireEvent.click(screen.getByText('Save checked record'))
  await screen.findByText(/may already be recorded/)
  expect(screen.getByLabelText('Amount (₪)').disabled).toBe(true)
})
