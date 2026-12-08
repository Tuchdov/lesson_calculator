import { createElement } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PaymentsPage } from '../../src/components/PaymentsPage.jsx'
import { MARK_PAID_EVIDENCE, linkInputs } from '../../src/lib/payments.js'

const MONTH = '2026-11'
const base = {
  aliases: [], revision: 3, hold: null, invoices: [], payments: [], pending: [], legacy: [], reviewRequests: [], request: null,
  currentAgorot: 0, currentVersion: null, paidAgorot: 0, priorAgorot: 0, remainingAgorot: 0,
}
const dana = { ...base, id: 'dana', name: 'דנה לוי', aliases: ['דנה לוי'], invoices: [{ id: 'i1', month: '2026-10', chargeAgorot: 30000, paidAgorot: 0 }, { id: 'i2', month: MONTH, chargeAgorot: 30000, paidAgorot: 0 }], priorAgorot: 30000, remainingAgorot: 60000, currentAgorot: 30000, currentVersion: 1 }
const gil = { ...base, id: 'gil', name: 'Gil Cohen', aliases: ['Gil Cohen'], invoices: [{ id: 'i3', month: MONTH, chargeAgorot: 45000, paidAgorot: 0 }], remainingAgorot: 45000, request: { id: 'gil-link', reusable: true, link: 'https://pay.example/gil', inputs: linkInputs({ payerName: 'Gil Cohen', lessonStudent: 'Gil Cohen', phone: '0527654321' }) } }
const noa = { ...base, id: 'noa', name: 'Noa Mizrahi', invoices: [{ id: 'i4', month: MONTH, chargeAgorot: 30000, paidAgorot: 0 }], remainingAgorot: 30000, pending: [{ id: 'e1', transactionId: 'T1', amountAgorot: 30000, statusCode: '2' }], hold: 'Payment reported' }
const omer = { ...base, id: 'omer', name: 'Omer Paz', invoices: [{ id: 'i5', month: MONTH, chargeAgorot: 30000, paidAgorot: 30000 }], payments: [{ id: 'p1', source: 'cash', netAgorot: 30000 }] }
const details = { 'דנה לוי': { phone: '0501234567', full_name: 'דנה לוי' }, 'Gil Cohen': { phone: '0527654321' } }

/**
 * A useBilling result for the page.
 * @param {object} [overrides] Billing view fields.
 * @param {object} [extra] Hook fields (loading, error, action).
 * @returns {object} The fake hook result.
 */
function billing(overrides = {}, extra = {}) {
  return { data: { month: MONTH, mode: 'live', recovery: false, unmatchedReports: 0, integrationNotices: [], students: [dana, gil, noa, omer], ...overrides }, loading: false, error: null, refresh: vi.fn(), action: vi.fn(async () => ({})), ...extra }
}
/**
 * Renders the page with defaults.
 * @param {object} [props] Overrides.
 * @returns {object} The render result and props.
 */
function renderPage(props = {}) {
  const all = { billing: billing(), month: MONTH, onMonthChange: vi.fn(), customerDetails: details, onCustomerDetailChange: vi.fn(async () => {}), onNavigate: vi.fn(), ...props }
  return { ...render(createElement(PaymentsPage, all)), props: all }
}
const rowOf = name => screen.getByText(name).closest('tr')

beforeEach(() => { vi.stubGlobal('crypto', { randomUUID: () => 'action-1234' }) })

describe('Payments page', () => {
  // Value: protects=the first thing read answers "who owes me?" with the right order and figures; fails_when=summary math or status order regresses; why_new=payments-first home page; seam=useBilling result
  it('leads with the outstanding total and lists who needs action, overdue first', () => {
    renderPage()
    expect(screen.getByText('₪1,350')).toBeTruthy()
    expect(screen.getByText('1 overdue · 1 to check · 1 waiting · 1 paid')).toBeTruthy()
    const names = screen.getAllByRole('row').slice(1).map(r => r.querySelector('bdi')?.textContent)
    expect(names).toEqual(['דנה לוי', 'Noa Mizrahi', 'Gil Cohen'])
    expect(within(rowOf('דנה לוי')).getByText('Overdue')).toBeTruthy()
    expect(within(rowOf('דנה לוי')).getByText('since Oct')).toBeTruthy()
    expect(within(rowOf('Gil Cohen')).getByText('Link ready')).toBeTruthy()
    expect(screen.queryByText('Omer Paz')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Paid/ }))
    expect(screen.getByRole('button', { name: /^Paid/ }).getAttribute('aria-pressed')).toBe('true')
    expect(within(rowOf('Omer Paz')).getByText('by cash')).toBeTruthy()
  })

  // Value: protects=a cash payment is recorded once with the source, amount and evidence the ledger requires; fails_when=evidence under 5 chars, wrong source, or amount not in agorot; why_new=Mark paid without the evidence form; seam=billing.action
  it('marks a part payment in cash and offers a correction', async () => {
    const { props } = renderPage()
    fireEvent.click(within(rowOf('דנה לוי')).getByRole('button', { name: 'Mark paid' }))
    const amount = screen.getByLabelText(/Amount/)
    expect(amount.value).toBe('600.00')
    expect(document.activeElement).toBe(screen.getByLabelText('Cash'))
    fireEvent.change(amount, { target: { value: '200' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Record ₪200' })))
    expect(props.billing.action).toHaveBeenCalledWith('recordManual', { studentId: 'dana', revision: 3, actionId: 'action-1234', amountAgorot: 20000, source: 'cash', evidence: MARK_PAID_EVIDENCE })
    expect(MARK_PAID_EVIDENCE.length).toBeGreaterThanOrEqual(5)
    expect(screen.getByRole('status').textContent).toContain('Recorded ₪200 cash from דנה לוי')
    fireEvent.click(screen.getByRole('button', { name: 'Correct…' }))
    expect(screen.getByText('Manage payments').closest('details').open).toBe(true)
  })

  // Value: protects=a balance that changed elsewhere is never recorded against blindly; fails_when=a 409 is shown raw or the panel closes and loses the amount; why_new=Mark paid; seam=billing.action rejection
  it('keeps the panel open and refreshes when the balance changed', async () => {
    const b = billing({}, { action: vi.fn(async () => { throw Object.assign(new Error('Billing changed.'), { status: 409 }) }) })
    renderPage({ billing: b })
    fireEvent.click(within(rowOf('Gil Cohen')).getByRole('button', { name: 'Mark paid' }))
    fireEvent.click(screen.getByLabelText('Bank transfer'))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Record ₪450' })))
    expect(b.action.mock.calls[0][1].source).toBe('bank')
    expect(b.refresh).toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('This balance just changed. Check the amount and record again.')
    expect(screen.getByLabelText(/Amount/).value).toBe('450.00')
  })

  // Value: protects=keyboard users can leave a panel and land where they were; fails_when=Esc does nothing or focus is lost to the body; why_new=inline row panels; seam=DOM focus
  it('closes a panel with Esc and returns focus to its button', () => {
    renderPage()
    const trigger = within(rowOf('Gil Cohen')).getByRole('button', { name: 'Mark paid' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(screen.getByLabelText(/Amount/), { key: 'Escape' })
    expect(screen.queryByLabelText(/Amount/)).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  // Value: protects=a reminder carries the real balance and the ready link, and never fails silently; fails_when=the link is dropped, or a blocked popup leaves nothing to send; why_new=Remind; seam=window.open
  it('reminds over WhatsApp, with a copy fallback when it cannot open', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({})
    renderPage()
    fireEvent.click(within(rowOf('Gil Cohen')).getByRole('button', { name: 'Remind' }))
    const url = new URL(open.mock.calls[0][0])
    expect(url.pathname).toBe('/972527654321')
    expect(url.searchParams.get('text')).toContain('₪450')
    expect(url.searchParams.get('text')).toContain('https://pay.example/gil')
    open.mockReturnValue(null)
    fireEvent.click(within(rowOf('דנה לוי')).getByRole('button', { name: 'Remind' }))
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect(screen.getByRole('textbox').value).toContain('₪600')
    expect(screen.getByRole('textbox').value).not.toContain('{link}')
  })

  // Value: protects=a student with no phone can still be reminded after one step; fails_when=Remind opens wa.me with no number; why_new=Add phone; seam=onCustomerDetailChange
  it('asks for a phone before reminding and saves it under the student', async () => {
    const { props } = renderPage({ customerDetails: {} })
    expect(within(rowOf('Gil Cohen')).queryByRole('button', { name: 'Remind' })).toBeNull()
    fireEvent.click(within(rowOf('Gil Cohen')).getByRole('button', { name: 'Add phone' }))
    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save phone' }))
    expect(screen.getByRole('alert').textContent).toMatch(/050-1234567/)
    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: '052-765-4321' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save phone' })))
    expect(props.onCustomerDetailChange).toHaveBeenCalledWith('Gil Cohen', { phone: '052-765-4321' })
  })

  // Value: protects=a reported Grow payment is checked, not reminded about or marked paid twice; fails_when=Check rows get Remind/Mark paid; why_new=status model; seam=BillingActions
  it('offers only Review on a row to check, opening the full payment actions', () => {
    renderPage()
    const row = rowOf('Noa Mizrahi')
    expect(within(row).queryByRole('button', { name: 'Mark paid' })).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Review' }))
    expect(screen.getByText('Confirm after checking Grow')).toBeTruthy()
  })

  // Value: protects=nothing is recorded or sent while billing is paused, and the reason is visible, not only a tooltip; fails_when=actions stay enabled in recovery mode; why_new=Payments page; seam=billing.data.recovery
  it('pauses recording and reminders in recovery mode with a visible reason', () => {
    renderPage({ billing: billing({ recovery: true }) })
    expect(screen.getByText(/Collection is paused \(recovery mode\)/)).toBeTruthy()
    expect(within(rowOf('Gil Cohen')).getByRole('button', { name: 'Mark paid (paused)' }).disabled).toBe(true)
    expect(within(rowOf('Gil Cohen')).getByRole('button', { name: 'Remind (paused)' }).disabled).toBe(true)
  })

  // Value: protects=a failed refresh never blanks the page or reads as "nobody owes"; fails_when=error replaces the list; why_new=Payments page states; seam=useBilling error
  it('keeps the last list, dimmed, when a refresh fails, and offers Retry', () => {
    const ok = billing()
    const { rerender, props } = renderPage({ billing: ok })
    const failed = { ...ok, data: null, error: 'Database unavailable' }
    rerender(createElement(PaymentsPage, { ...props, billing: failed }))
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load payments")
    expect(screen.getByText('Gil Cohen')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(failed.refresh).toHaveBeenCalled()
  })

  // Value: protects=a new account is pointed at billing, and an all-paid month says so instead of an empty table; fails_when=empty states regress; why_new=Payments page states; seam=useBilling result
  it('explains empty states and links to Bill this month', () => {
    const { props, unmount } = renderPage({ billing: billing({ students: [] }) })
    fireEvent.click(screen.getByRole('button', { name: 'Bill this month' }))
    expect(props.onNavigate).toHaveBeenCalledWith('calculator')
    unmount()
    renderPage({ billing: billing({ students: [omer] }) })
    expect(screen.getByText('Nobody needs action for November 2026. 1 student is paid.')).toBeTruthy()
  })

  // Value: protects=billing notices are still reachable after leaving the calculator; fails_when=a Make acknowledgement can't be recorded or old links vanish; why_new=notices moved from the calculator; seam=billing.action
  it('gathers billing notices in Needs attention', async () => {
    const legacy = { ...omer, legacy: [{ id: 'l1', month: '2026-01', amountAgorot: 10000 }] }
    const b = billing({ unmatchedReports: 2, integrationNotices: [{ id: 'job1', operation: 'approve', transactionId: 'T9', error: 'timeout' }], students: [gil, legacy] })
    renderPage({ billing: b })
    fireEvent.click(screen.getByRole('button', { name: /3 notices need attention/ }))
    expect(screen.getByText(/2 Grow notifications are waiting/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText(/acknowledgement checked in Make/), { target: { value: 'Checked run 42' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Record that you checked it' })))
    expect(b.action).toHaveBeenCalledWith('resolveApproval', { jobId: 'job1', evidence: 'Checked run 42' })
    fireEvent.click(within(screen.getByText(/old payment link from January 2026/).closest('li')).getByRole('button', { name: 'Review' }))
    expect(screen.getByText('Record paid / closed status checked in Grow')).toBeTruthy()
  })

  // Value: protects=the month picker moves across years and sorting announces itself; fails_when=December→January breaks or aria-sort is missing; why_new=Payments page; seam=onMonthChange
  it('steps months and sorts by a column with aria-sort', () => {
    const { props } = renderPage({ month: '2026-12', billing: billing({ month: '2026-12' }) })
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }))
    expect(props.onMonthChange).toHaveBeenCalledWith('2027-01')
    fireEvent.click(screen.getByRole('button', { name: 'Owes' }))
    expect(screen.getByRole('button', { name: /Owes/ }).closest('th').getAttribute('aria-sort')).toBe('ascending')
  })
})

it('requires the refreshed balance to be reviewed after another tab records a payment', async () => {
  const { rerender, props } = renderPage()
  fireEvent.click(within(rowOf('Gil Cohen')).getByRole('button', { name: 'Mark paid' }))
  const changed = { ...gil, request: null, revision: 4, remainingAgorot: 31000 }
  const latest = billing({ students: [changed] })
  rerender(createElement(PaymentsPage, { ...props, billing: latest }))
  expect(screen.getByRole('button', { name: 'Record ₪450' }).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Review new amount' }))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Record ₪310' })))
  expect(latest.action).toHaveBeenCalledWith('recordManual', expect.objectContaining({ revision: 4, amountAgorot: 31000 }))
})

it('omits a stale payer link and keeps a failed clipboard reminder selectable', async () => {
  const deny = vi.fn(async () => { throw new Error('permission denied') })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: deny } })
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  renderPage({ customerDetails: { ...details, 'Gil Cohen': { phone: '0551112222', full_name: 'Parent Cohen' } } })
  fireEvent.click(within(rowOf('Gil Cohen')).getByRole('button', { name: 'Remind' }))
  const url = new URL(open.mock.calls[0][0])
  expect(url.searchParams.get('text')).not.toContain(gil.request.link)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy' })))
  expect(screen.getByText(/Copy failed/)).toBeTruthy()
  expect(screen.getByRole('textbox').value).toContain('₪450')
  delete navigator.clipboard
})

it('keeps historical review open before the first invoice and after a failed refresh', () => {
  const legacy = { ...base, id: 'legacy', name: 'Historical Student', legacy: [{ id: 'l1', month: '2026-01', amountAgorot: 10000 }] }
  const original = billing({ students: [legacy] })
  const { rerender, props } = renderPage({ billing: original })
  fireEvent.click(screen.getByRole('button', { name: /notice needs attention/ }))
  const notice = screen.getByText(/old payment link from January 2026/).closest('li')
  fireEvent.click(within(notice).getByRole('button', { name: 'Review' }))
  rerender(createElement(PaymentsPage, { ...props, billing: billing({}, { data: null, error: 'Offline' }) }))
  expect(screen.getByText('Manage payments').closest('details').open).toBe(true)
  expect(screen.getByRole('button', { name: /Record paid \/ closed status/ }).disabled).toBe(true)
})

it.each([
  ['', null, 'Default for Rina Paz, ינואר: ₪100.50 https://pay.example/old'],
  ['Custom for {first_name}, {month}: {lessons} lessons, ₪{amount}\n[קישור לתשלום]', '4', 'Custom for Rina, ינואר: 4 lessons, ₪100.50\nhttps://pay.example/old'],
])('uses the saved payment template when resending a historical link (%j)', (message, lessonCount, expected) => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const legacy = {
    ...base, id: 'legacy', name: 'Historical Student', aliases: ['Former Name'], remainingAgorot: 50000,
    legacy: [{ id: 'l1', month: '2026-01', amountAgorot: 10050, url: 'https://pay.example/old' }],
  }
  const b = billing({ students: [legacy] })
  renderPage({
    billing: b,
    customerDetails: { 'Former Name': { phone: '0501234567', full_name: 'Rina Paz', message } },
    defaultMessage: 'Default for {payer}, {month}: ₪{amount} {link}',
  })
  fireEvent.click(screen.getByRole('button', { name: /notice needs attention/ }))
  const notice = screen.getByText(/old payment link from January 2026/).closest('li')
  fireEvent.click(within(notice).getByRole('button', { name: 'Review' }))
  const send = screen.getByRole('button', { name: /Send in WhatsApp/ })
  if (lessonCount !== null) {
    expect(send.disabled).toBe(true)
    expect(screen.getByLabelText('Lessons in 2026-01').value).toBe('')
    fireEvent.change(screen.getByLabelText('Lessons in 2026-01'), { target: { value: lessonCount } })
  }
  expect(send.disabled).toBe(false)
  fireEvent.click(send)
  const url = new URL(open.mock.calls[0][0])
  expect(url.pathname).toBe('/972501234567')
  expect(url.searchParams.get('text')).toBe(expected)
  expect(b.action).not.toHaveBeenCalled()
})
