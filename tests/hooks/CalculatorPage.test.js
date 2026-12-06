import { createElement } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CalculatorPage } from '../../src/components/CalculatorPage.jsx'
import { requestPaymentLinks } from '../../src/lib/paymentLinkClient.js'
import { useBilling } from '../../src/hooks/useBilling.js'
import { calculatePayments, DEFAULT_LESSON_KEYWORDS } from '../../src/lib/calendarPayments.js'
import { linkInputs } from '../../src/lib/payments.js'
import { computeRowAmount, resolveRowPrices } from '../../src/lib/rowPricing.js'

vi.mock('../../src/lib/paymentLinkClient.js', () => ({ requestPaymentLinks: vi.fn() }))
vi.mock('../../src/hooks/useBilling.js', () => ({ useBilling: vi.fn() }))

const month = '2026-03'
const lesson = (title, day, minutes = 60) => {
  const start = new Date(Date.UTC(2026, 2, day, 10))
  return {
    id: `${title}-${day}`,
    summary: `${title} - פיתוח קול`,
    start: { dateTime: start.toISOString() },
    end: { dateTime: new Date(start.getTime() + minutes * 60000).toISOString() },
  }
}
const customPrices = { 'Ella Oz (a)': { '60': 230, '45': 200, '30': 180 } }
const customerDetails = {
  'Dana Levy': { phone: '050-1234567' },
  'Noa Cohen': { phone: '050-2345678' },
  'Ella Oz (a)': { phone: '050-1111111' },
  'Ella Oz (b)': { phone: '050-2222222' },
  Gil: { phone: '050-3456789' },
  'Tal Ron': { phone: '050-4567890' },
  'Omer Paz': { phone: '050-5678901', full_name: 'Rina Paz' },
  'Lior Ben': { phone: '050-6789012' },
}
const config = {
  prices: {
    regular: { '60': 200, '45': 150, '30': 100 },
    non_regular: { '60': 250, '45': 180, '30': 120 },
  },
}
const events = [
  lesson('Dana Levy', 2),
  lesson('Noa Cohen', 3), lesson('Noa Cohen', 10, 75),
  lesson('Ella Oz', 4),
  lesson('Maya Bar', 5),
  lesson('Gil', 6),
  lesson('Tal Ron', 9),
  lesson('Omer Paz', 11), lesson('Omer Paz', 12, 75),
  lesson('Lior Ben', 13),
]
const calcConfig = { ...config, custom_prices: customPrices, customer_details: customerDetails }
const { rows, summary } = calculatePayments(events, calcConfig, month)
const amountOverrides = { [`${month}:Omer Paz`]: 321 }

// Every row's charge saved in the ledger as the table computes it, so the
// eligibility rules below are what decides who gets a link. Tal Ron already
// has a ready link made with today's details.
const students = rows.map((row, i) => {
  const prices = resolveRowPrices(row.student, row.student_type === 'regular', config, customPrices[row.student])
  const amount = amountOverrides[`${month}:${row.student}`] ?? computeRowAmount(row, prices, {}, month).amount
  const agorot = Math.round(amount * 100)
  const request = row.student === 'Tal Ron'
    ? { id: 'request-tal', state: 'ready', reusable: true, link: 'https://pay.example/tal', inputs: linkInputs({ payerName: 'Tal Ron', phone: '050-4567890', lessonStudent: 'Tal Ron' }) }
    : null
  return {
    id: `student-${i}`, name: row.student, aliases: [row.student], revision: 1,
    currentAgorot: agorot, currentVersion: 1, paidAgorot: 0, priorAgorot: 0, remainingAgorot: agorot,
    invoices: [{ id: `invoice-${i}`, month, chargeAgorot: agorot, version: 1 }],
    pending: [], payments: [], legacy: [], hold: null, request,
  }
})
const idOf = name => students.find(s => s.name === name).id
const nameOf = id => students.find(s => s.id === id).name
function ledger() {
  return { data: { month, mode: 'live', recovery: false, students }, loading: false, error: null, refresh: vi.fn(async () => {}), action: vi.fn() }
}
// [student, payer, amount due] for each link requested.
// Request IDs are hashed (crypto.subtle) before the batch is sent, so a run
// finishes a few ticks after the click.
const prepareAll = async props => {
  await act(async () => { fireEvent.click(screen.getByText('Prepare all links')) })
  await vi.waitFor(() => expect(props.onPreparingChange).toHaveBeenLastCalledWith(false))
}
const minted = () => requestPaymentLinks.mock.calls.flatMap(([, items]) => items).map(item => [item.lessonStudent, item.studentName, students.find(s => s.id === item.studentId).remainingAgorot / 100])

function pageProps(overrides = {}) {
  return {
    userEmail: 'teacher@example.com',
    getAccessToken: vi.fn(),
    config,
    calendar: { rows, summary, loading: false, error: null, calculate: vi.fn(), calculatedWith: config },
    month, onMonthChange: vi.fn(),
    customPrices, customerDetails,
    amountOverrides,
    reviewResolutions: {},
    preparing: false, onPreparingChange: vi.fn(),
    prepareStatus: { [`${month}:Lior Ben`]: 'loading', '2026-09:Dana Levy': 'loading' }, onPrepareStatusChange: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
  useBilling.mockReset().mockImplementation(ledger)
  requestPaymentLinks.mockReset().mockImplementation(async (_token, items) => items.map(item => ({ state: 'ready', link: `https://pay.example/${encodeURIComponent(item.studentName)}` })))
})

describe('CalculatorPage Prepare all links', () => {
  // Value: protects=bulk minting only bills rows whose amount and payer are final (skips unresolved review, name conflicts, missing phone, single-word payer, an already-usable link, a row already minting) and charges a manual override, not the computed amount; fails_when=any eligibility filter in handlePrepareAll is dropped or the override is ignored; why_new=Prepare-all skip rules had no test; seam=none
  it('mints links only for rows that are ready to bill', async () => {
    expect(rows.find(r => r.student === 'Ella Oz (a)').name_conflicts).toEqual(['phone'])
    const props = pageProps()
    render(createElement(CalculatorPage, props))
    expect(screen.queryByRole('status')).toBeNull()

    await prepareAll(props)

    expect(minted().sort()).toEqual([
      ['Dana Levy', 'Dana Levy', 250],
      ['Omer Paz', 'Rina Paz', 321],
    ])
    const items = requestPaymentLinks.mock.calls.flatMap(([, batch]) => batch)
    expect(items.every(item => item.month === month && item.requestId)).toBe(true)
    expect(items.find(item => item.studentId === idOf('Omer Paz'))).toMatchObject({ phone: '050-5678901', numberOfLessons: 1 })
    expect(requestPaymentLinks.mock.calls[0][2]).toBe('teacher@example.com')
    expect(props.onPreparingChange.mock.calls).toEqual([[true], [false]])
  })
})

describe('CalculatorPage stale table', () => {
  // Value: protects=a Settings change since Calculate pauses Prepare all with a reason, while saving a list that equals its default does not; fails_when=staleness compares raw values (null vs the default array) or Prepare all ignores it; why_new=stale gating had no component test; seam=none
  it('pauses Prepare all only when an applied setting really changed', async () => {
    const fresh = pageProps({ calendar: { rows, summary, loading: false, error: null, calculate: vi.fn(), calculatedWith: config }, config: { ...config, lesson_keywords: [...DEFAULT_LESSON_KEYWORDS] } })
    const { rerender } = render(createElement(CalculatorPage, fresh))
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText('Prepare all links').disabled).toBe(false)

    const stale = pageProps({ config: { ...config, lesson_keywords: ['שיעור'] } })
    rerender(createElement(CalculatorPage, stale))
    expect(screen.getByRole('status').textContent).toMatch(/^Settings changed since this calculation/)
    const button = screen.getByText('Prepare all links')
    expect(button.disabled).toBe(true)
    expect(button.title).toBe('Press Calculate again first')
    await act(async () => { fireEvent.click(button) })
    expect(requestPaymentLinks).not.toHaveBeenCalled()
    expect(stale.onPreparingChange).not.toHaveBeenCalled()
  })
})

describe('CalculatorPage failed mint', () => {
  // Value: protects=one failed link shows its error on that row for this month only, and the rest of the run still completes; fails_when=the error is keyed without the month, or a failure aborts the batch; why_new=the Prepare-all error path had no test; seam=requestPaymentLinks
  it('records the error for the month and keeps going', async () => {
    requestPaymentLinks.mockImplementation(async (_token, items) => items.map(item => (
      nameOf(item.studentId) === 'Dana Levy' ? { state: 'error', error: 'Grow is down' } : { state: 'ready', link: 'https://pay.example/ok' }
    )))
    let status = {}
    const props = pageProps({ onPrepareStatusChange: vi.fn(update => { status = update(status) }) })
    render(createElement(CalculatorPage, props))
    await prepareAll(props)

    expect(status[`${month}:Dana Levy`]).toEqual({ error: 'Grow is down' })
    expect(status[`${month}:Omer Paz`]).toBeNull()
    expect(props.onPreparingChange.mock.calls).toEqual([[true], [false]])
  })
})

describe('CalculatorPage removed students', () => {
  // Value: protects=a student removed from the month drops out of the table, total and Prepare all for that month only, and ✕ / the chip save and clear it; fails_when=removed rows still mint links or count in the total, or the buttons save the wrong month or student; why_new=remove-for-month is new; seam=none
  it('leaves a removed student out and can bring them back', async () => {
    const props = pageProps({
      excludedStudents: { [`${month}:Omer Paz`]: true },
      onExcludedStudentChange: vi.fn(),
    })
    render(createElement(CalculatorPage, props))
    expect(screen.queryByText('Omer Paz')).toBeNull()
    expect(screen.getByText('Removed from 2026-03:')).toBeTruthy()

    await prepareAll(props)
    expect(minted().map(([student, , amount]) => [student, amount])).toEqual([['Dana Levy', 250]])

    await act(async () => { fireEvent.click(screen.getByLabelText('Remove Dana Levy from 2026-03')) })
    expect(props.onExcludedStudentChange).toHaveBeenCalledWith(month, 'Dana Levy', true)
    await act(async () => { fireEvent.click(screen.getByText('Omer Paz ↺')) })
    expect(props.onExcludedStudentChange).toHaveBeenCalledWith(month, 'Omer Paz', false)
  })

  // Value: protects=a failed restore save is reported next to the chips and the student stays removed for a retry; fails_when=the rejection from the store goes unhandled and the chip click fails silently; why_new=restore had no error path; seam=onExcludedStudentChange
  it('shows an error when adding a student back fails', async () => {
    const props = pageProps({
      excludedStudents: { [`${month}:Omer Paz`]: true },
      onExcludedStudentChange: vi.fn(async () => { throw new Error('storage is full') }),
    })
    render(createElement(CalculatorPage, props))
    await act(async () => { fireEvent.click(screen.getByText('Omer Paz ↺')) })
    expect(screen.getByRole('alert').textContent).toBe("Couldn't add Omer Paz back: storage is full. Try again.")
    expect(screen.getByText('Omer Paz ↺')).toBeTruthy()
  })
})
