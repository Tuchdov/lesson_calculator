import { createElement } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EditableTable } from '../../src/components/EditableTable.jsx'
import { linkInputs } from '../../src/lib/payments.js'
import { lessonStudentName, payerName } from '../../src/lib/rowPricing.js'

const config = {
  prices: {
    regular: { '60': 200, '45': 150, '30': 100 },
    non_regular: { '60': 250, '45': 180, '30': 120 },
  },
}
const month = '2026-03'
const reviewItem = {
  id: 'e1', summary: 'Dana Levy - פיתוח קול', start: '2026-03-10T10:00:00Z', minutes: 75, makeup: false, auto: null,
}
// The ledger student behind a row whose ₪200 charge is saved for the month.
const saved = (id, request = null) => ({
  id, name: id, aliases: [id], revision: 1, currentAgorot: 20000, currentVersion: 1, paidAgorot: 0, priorAgorot: 0, remainingAgorot: 20000,
  invoices: [{ id: `invoice-${id}`, month: '2026-03', chargeAgorot: 20000, version: 1 }], pending: [], payments: [], legacy: [], hold: null, request,
})
const cleanRow = {
  student: 'Dana Levy', aliases: [], name_conflicts: [], student_type: 'regular',
  lessons_60: 1, lessons_45: 0, lessons_30: 0, amount_due: 200, review_items: [], billingStudent: saved('Dana Levy'),
}
// What CalculatorPage sends the ledger for a row (its rowLink).
const rowLink = (row, details) => {
  const studentName = payerName(details, row)
  const lessonStudent = lessonStudentName(row)
  return { studentName, phone: details.phone, lessonStudent, inputs: linkInputs({ payerName: studentName, phone: details.phone, lessonStudent }) }
}
const billing = { data: { month: '2026-03', mode: 'live', recovery: false, students: [] }, loading: false, error: null, refresh: vi.fn(), action: vi.fn(), prepare: vi.fn(), rowLink }
const customerDetails = { 'Dana Levy': { phone: '050-1234567' } }
const PREPARE = '🔗 הכן קישור'

function baseProps(overrides = {}) {
  return {
    rows: [cleanRow], config, month, customerDetails,
    onRowStatusChange: vi.fn(), billing,
    prepareStatus: {}, reviewResolutions: {}, sendBlocked: false,
    ...overrides,
  }
}

// Clicks every button in the table (send, chips) so no path that
// could mint a link is left untried.
async function clickEverything() {
  for (const button of screen.queryAllByRole('button')) {
    await act(async () => { fireEvent.click(button) })
  }
}

beforeEach(() => {
  billing.prepare.mockReset().mockResolvedValue(undefined)
  vi.spyOn(window, 'open').mockImplementation(() => null)
})

it('uses the student message and historical link details from Manage payments', () => {
  const student = {
    ...cleanRow.billingStudent, hold: 'Historical payment link',
    legacy: [{ id: 'old', month: '2026-02', amountAgorot: 15000, url: 'https://pay.example/old' }],
  }
  render(createElement(EditableTable, baseProps({
    rows: [{ ...cleanRow, billingStudent: student }],
    defaultMessage: 'Default {link}',
    customerDetails: { 'Dana Levy': { phone: '050-1234567', message: 'Custom {first_name} {month} ₪{amount}' } },
  })))
  fireEvent.click(screen.getByText('Manage payments'))
  fireEvent.click(screen.getByRole('button', { name: /Send in WhatsApp/ }))
  const url = new URL(window.open.mock.calls[0][0])
  expect(url.searchParams.get('text')).toBe('Custom Dana פברואר ₪150\nhttps://pay.example/old')
})

it('only prefills a historical lesson count for a matching calculated month and amount', () => {
  const student = {
    ...cleanRow.billingStudent,
    legacy: [
      { id: 'matching', month, amountAgorot: 20000, url: 'https://pay.example/matching' },
      { id: 'different-amount', month, amountAgorot: 15000, url: 'https://pay.example/different-amount' },
      { id: 'different-month', month: '2026-02', amountAgorot: 20000, url: 'https://pay.example/different-month' },
    ],
  }
  const props = baseProps({
    rows: [{ ...cleanRow, billingStudent: student }],
    defaultMessage: 'היו לנו {lessons} שיעורים סה״כ {amount} ש״ח',
  })
  const { rerender } = render(createElement(EditableTable, props))
  fireEvent.click(screen.getByText('Manage payments'))
  const [matching, differentAmount] = screen.getAllByLabelText('Lessons in 2026-03')
  expect(matching.value).toBe('1')
  expect(differentAmount.value).toBe('')
  expect(screen.getByLabelText('Lessons in 2026-02').value).toBe('')
  fireEvent.click(screen.getAllByRole('button', { name: /Send in WhatsApp/ })[0])
  const url = new URL(window.open.mock.calls[0][0])
  expect(url.searchParams.get('text')).toBe('היו לנו 1 שיעורים סה״כ 200 ש״ח\nhttps://pay.example/matching')

  rerender(createElement(EditableTable, { ...props, sendBlocked: true }))
  expect(matching.value).toBe('')
})

describe('EditableTable send guards', () => {
  // Value: protects=no payment link is minted for a row whose amount is not final (unresolved review item), that is probably two students (name_conflicts), or whose table is stale (sendBlocked), and the row mints normally once the block clears; fails_when=any guard in handleSendClick or the WhatsApp-cell branches is dropped, letting a wrong amount or wrong payer reach Grow; why_new=send blocking had no component test; seam=none
  it.each([
    ['an unresolved review item',
      { rows: [{ ...cleanRow, review_items: [reviewItem] }] },
      { rows: [{ ...cleanRow, review_items: [reviewItem] }], reviewResolutions: { [`${month}:Dana Levy:e1`]: { mode: 'free' } } }],
    ['saved spellings that conflict',
      { rows: [{ ...cleanRow, aliases: ['Dana Levy (2)'], name_conflicts: ['phone'] }] },
      { rows: [cleanRow] }],
    ['a stale calculation', { sendBlocked: true }, { sendBlocked: false }],
  ])('never requests a link for a row with %s', async (_label, blocked, unblocked) => {
    const { rerender } = render(createElement(EditableTable, baseProps(blocked)))
    await clickEverything()
    expect(billing.prepare).not.toHaveBeenCalled()
    expect(window.open).not.toHaveBeenCalled()

    const props = baseProps(unblocked)
    rerender(createElement(EditableTable, props))
    await act(async () => { fireEvent.click(screen.getByText(PREPARE)) })
    expect(billing.prepare).toHaveBeenCalledTimes(1)
    expect(billing.prepare).toHaveBeenCalledWith(cleanRow.billingStudent, expect.objectContaining({
      studentName: 'Dana Levy', phone: '050-1234567', lessonStudent: 'Dana Levy',
    }))
  })
})

describe('EditableTable with a ready link', () => {
  const ready = {
    id: 'request-omer', state: 'ready', reusable: true, link: 'https://pay.example/omer',
    inputs: linkInputs({ payerName: 'Rina Paz', phone: '050-5678901', lessonStudent: 'Omer Paz' }),
  }
  const omer = { ...cleanRow, student: 'Omer Paz', billingStudent: saved('Omer Paz', ready) }
  const details = { 'Omer Paz': { phone: '050-5678901', full_name: 'Rina Paz' } }
  const props = overrides => baseProps({
    rows: [omer], customerDetails: details,
    defaultMessage: 'שלום {payer}, {student}: ₪{amount} {link}', onCustomPriceChange: vi.fn(), ...overrides,
  })

  // Value: protects=a stale table keeps a ready link's WhatsApp button and the inline price edit locked, says why, and once fresh sends a message greeting the payer; fails_when=sendBlocked only guards the prepare path, the edit lock is dropped, or {student} turns back into the lesson student; why_new=the ready-link branch and edit lock had no test; seam=none
  it('pauses send and edits while stale, then sends to the payer', async () => {
    const blocked = props({ sendBlocked: true })
    const { rerender } = render(createElement(EditableTable, blocked))
    const send = screen.getByText('📱 שלח')
    expect(send.disabled).toBe(true)
    expect(send.title).toBe('Press Calculate again first')
    // The rate and the amount both read ₪200; neither opens an editor.
    const editable = screen.getAllByText('₪200')
    expect(editable).toHaveLength(2)
    for (const cell of editable) {
      expect(cell.title).toBe('Press Calculate again first')
      fireEvent.doubleClick(cell)
    }
    expect(screen.queryByRole('textbox')).toBeNull()
    await clickEverything()
    expect(window.open).not.toHaveBeenCalled()
    expect(billing.prepare).not.toHaveBeenCalled()
    expect(blocked.onCustomPriceChange).not.toHaveBeenCalled()

    rerender(createElement(EditableTable, props()))
    await act(async () => { fireEvent.click(screen.getByText('📱 שלח')) })
    expect(billing.prepare).not.toHaveBeenCalled()
    const url = new URL(window.open.mock.calls[0][0])
    expect(url.searchParams.get('text')).toBe('שלום Rina Paz, Rina Paz: ₪200 https://pay.example/omer')
  })

  // Value: protects=a ready link made for another payer, phone or invoice text is never sent, and the row says to close it in Grow first; fails_when=the ledger's reusable flag alone decides, sending the old invoice to the new details; why_new=main's link fingerprint carried into the ledger; seam=none
  it('holds a ready link whose payment details changed', async () => {
    render(createElement(EditableTable, props({ customerDetails: { 'Omer Paz': { phone: '050-5678901', full_name: 'Dana Paz' } } })))
    expect(screen.queryByText('📱 שלח')).toBeNull()
    expect(screen.getByText('⚠️ קישור קיים').title).toMatch(/details changed/)
    await clickEverything()
    expect(window.open).not.toHaveBeenCalled()
    expect(billing.prepare).not.toHaveBeenCalled()
  })
})

describe('EditableTable alternative link', () => {
  const enter = async value => {
    fireEvent.click(screen.getByText('קישור חלופי'))
    fireEvent.change(screen.getByLabelText('קישור Grow חלופי:'), { target: { value } })
    await act(async () => { fireEvent.click(screen.getByText('שמור')) })
  }

  // Value: protects=while an entered link is being wrapped, no second link can be prepared or entered for the row, and the shared row status always clears; fails_when=the saving flag is dropped from busy or the finally block stops clearing progress; why_new=alternative links moved onto the billing ledger's row state; seam=billing.alternativeLink
  it.each(['success', 'failure'])('blocks competing actions while saving and clears progress on %s', async outcome => {
    let resolveRequest, rejectRequest
    const alternativeLink = vi.fn(() => new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject }))
    const props = baseProps({ billing: { ...billing, alternativeLink } })
    render(createElement(EditableTable, props))
    await enter('https://pay.grow.link/replacement')
    // This shared status also excludes the invoice from Prepare all links;
    // the row's prepare and save buttons show progress (…) meanwhile.
    expect(props.onRowStatusChange).toHaveBeenLastCalledWith('Dana Levy', 'loading')
    for (const button of [...screen.getAllByText('…'), screen.getByText('קישור חלופי')]) {
      expect(button.disabled).toBe(true)
      fireEvent.click(button)
    }
    expect(alternativeLink).toHaveBeenCalledTimes(1)
    expect(billing.prepare).not.toHaveBeenCalled()
    await act(async () => {
      if (outcome === 'success') resolveRequest('https://calc.example.com/api/pay?replacement')
      else rejectRequest(new Error('Wrapping failed'))
    })
    expect(props.onRowStatusChange).toHaveBeenLastCalledWith('Dana Levy', null)
    expect(screen.getByText(PREPARE).disabled).toBe(false)
    if (outcome === 'failure') {
      expect(screen.getByRole('alert').textContent).toBe('Wrapping failed')
      expect(screen.queryByText('📱 שלח קישור חלופי')).toBeNull()
    }
  })

  // Value: protects=the teacher can send one student a Grow link made outside the app, wrapped for the WhatsApp preview, for the balance owed, without preparing a ledger link; fails_when=the entered link isn't sent through billing.alternativeLink with the row's invoice fields, or the message uses another link or amount; why_new=per-student links on top of the billing ledger; seam=billing.alternativeLink
  it('wraps the entered link and sends it in WhatsApp', async () => {
    const wrapped = 'https://calc.example.com/api/pay?g=alternative&t=title&s=signature'
    const saved = {}
    const alternativeLink = vi.fn(async (row, link, _url, agorot) => { saved[row.student] = { link: wrapped, inputs: link.inputs, version: 1, agorot, savedAt: Date.UTC(2026, 11, 6) } })
    const props = baseProps({ billing: { ...billing, alternativeLink, savedAlternativeLink: row => saved[row.student] }, defaultMessage: '₪{amount} {link}' })
    const { rerender } = render(createElement(EditableTable, props))
    await enter('https://pay.grow.link/alternative')
    expect(alternativeLink).toHaveBeenCalledWith(cleanRow, expect.objectContaining({ studentName: 'Dana Levy', phone: '050-1234567' }), 'https://pay.grow.link/alternative', 20000)
    expect(billing.prepare).not.toHaveBeenCalled()
    rerender(createElement(EditableTable, { ...props }))
    fireEvent.click(screen.getByText(/📱 שלח קישור חלופי · 6\.12/))
    expect(new URL(window.open.mock.calls[0][0]).searchParams.get('text')).toBe(`₪200 ${wrapped}`)
  })

  // Value: protects=a link entered days ago can still be sent, but never once the payer/invoice text, the saved invoice or the balance changed; fails_when=usableAlternativeLink stops checking inputs, version or the remaining balance, resending a stale or paid link; why_new=entered links are now kept in the browser; seam=billing.savedAlternativeLink
  it.each([
    ['still fits the row', {}, {}, true],
    ['was made for other payment details', { inputs: 'other' }, {}, false],
    ['predates a changed saved invoice', { version: 0 }, {}, false],
    ['is for a balance already paid', {}, { remainingAgorot: 0 }, false],
    ['is for a balance since changed', {}, { remainingAgorot: 15000 }, false],
    ['was saved without an amount', { agorot: undefined }, {}, false],
  ])('a saved entered link that %s is offered: %s', (_label, entryChange, studentChange, offered) => {
    const inputs = linkInputs({ payerName: 'Dana Levy', phone: '050-1234567', lessonStudent: 'Dana Levy' })
    const entry = { link: 'https://calc.example.com/api/pay?saved', inputs, version: 1, agorot: 20000, savedAt: Date.UTC(2026, 11, 4), ...entryChange }
    const row = { ...cleanRow, billingStudent: { ...cleanRow.billingStudent, ...studentChange } }
    render(createElement(EditableTable, baseProps({ rows: [row], billing: { ...billing, savedAlternativeLink: () => entry } })))
    expect(screen.queryByText('קישור חלופי ✓') !== null).toBe(offered)
    fireEvent.click(screen.getByText(offered ? 'קישור חלופי ✓' : 'קישור חלופי'))
    expect(screen.queryByText(/📱 שלח קישור חלופי/) !== null).toBe(offered)
  })

  // Value: protects=a saved entered link can be sent while Billing refreshes its saved records, but not before the first load prices it; fails_when=the send waits on any Billing load, or runs with no records to price the amount; why_new=CodeRabbit on PR 24; seam=billing.loading
  it('offers a saved entered link during a Billing refresh but not the first load', () => {
    const inputs = linkInputs({ payerName: 'Dana Levy', phone: '050-1234567', lessonStudent: 'Dana Levy' })
    const entry = { link: 'https://calc.example.com/api/pay?saved', inputs, version: 1, agorot: 20000, savedAt: Date.UTC(2026, 11, 4) }
    const { rerender } = render(createElement(EditableTable, baseProps({ rows: [cleanRow], billing: { ...billing, loading: true, savedAlternativeLink: () => entry } })))
    fireEvent.click(screen.getByText('קישור חלופי ✓'))
    expect(screen.getByText(/📱 שלח קישור חלופי/).disabled).toBe(false)
    rerender(createElement(EditableTable, baseProps({ rows: [cleanRow], billing: { ...billing, data: null, loading: true, savedAlternativeLink: () => entry } })))
    expect(screen.getByText('קישור חלופי ✓').disabled).toBe(true)
  })

  // Value: protects=an unbilled row never offers a saved link once its charge is zero; fails_when=the amount check is skipped for rows without a billing student, sending ₪0 with an old link; why_new=CodeRabbit on PR 24; seam=billing.savedAlternativeLink
  it('does not offer a saved link on an unbilled row whose charge is now zero', () => {
    const inputs = linkInputs({ payerName: 'Dana Levy', phone: '050-1234567', lessonStudent: 'Dana Levy' })
    const entry = { link: 'https://calc.example.com/api/pay?saved', inputs, version: null, agorot: 20000, savedAt: Date.UTC(2026, 11, 4) }
    const row = { ...cleanRow, lessons_60: 0, amount_due: 0, billingStudent: undefined }
    render(createElement(EditableTable, baseProps({ rows: [row], billing: { ...billing, savedAlternativeLink: () => entry } })))
    expect(screen.queryByText('קישור חלופי ✓')).toBeNull()
  })

  // Value: protects=earlier debt on a row with only saved debt can still be collected with an entered link; fails_when=the alternative link reuses editLocked, which is always true for billing_only rows; why_new=CodeRabbit on PR 24; seam=billing.alternativeLink
  it('lets a row with only saved debt save an entered link', async () => {
    const alternativeLink = vi.fn(async () => {})
    const row = { ...cleanRow, lessons_60: 0, amount_due: 0, billing_only: true }
    render(createElement(EditableTable, baseProps({ rows: [row], billing: { ...billing, alternativeLink } })))
    await enter('https://pay.grow.link/debt')
    expect(alternativeLink).toHaveBeenCalledWith(row, expect.anything(), 'https://pay.grow.link/debt', 20000)
  })

  // Value: protects=a successful retry clears the earlier failure, and a URL can't be edited (then lost) while one is saving; fails_when=the error is only cleared on edit, or the input stays writable while saving; why_new=CodeRabbit on PR 24; seam=billing.alternativeLink
  it('clears an earlier failure on retry and locks the input while saving', async () => {
    let resolveRequest
    const alternativeLink = vi.fn()
      .mockRejectedValueOnce(new Error('Wrapping failed'))
      .mockImplementationOnce(() => new Promise(resolve => { resolveRequest = resolve }))
    render(createElement(EditableTable, baseProps({ billing: { ...billing, alternativeLink } })))
    await enter('https://pay.grow.link/retry')
    expect(screen.getByRole('alert').textContent).toBe('Wrapping failed')
    await act(async () => { fireEvent.click(screen.getByText('שמור')) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText('קישור Grow חלופי:').readOnly).toBe(true)
    await act(async () => resolveRequest())
    expect(screen.getByLabelText('קישור Grow חלופי:').readOnly).toBe(false)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // Value: protects=no ₪0 message goes out with an entered link; fails_when=the amount check is dropped; why_new=CodeRabbit on PR 24; seam=none
  it('does not offer an entered link when nothing is owed', () => {
    render(createElement(EditableTable, baseProps({ rows: [{ ...cleanRow, billingStudent: { ...saved('Dana Levy'), remainingAgorot: 0 } }] })))
    expect(screen.getByText('קישור חלופי').disabled).toBe(true)
  })

  // Value: protects=the teacher can send an old Grow link while the student still has an open ledger link; fails_when=an open request blocks the alternative link; why_new=the teacher resends old open links; seam=billing.alternativeLink
  it('allows an entered link while a ledger link is open', async () => {
    const alternativeLink = vi.fn(async () => {})
    const row = { ...cleanRow, billingStudent: saved('Dana Levy', { state: 'ready', link: 'https://pay.grow.link/open' }) }
    render(createElement(EditableTable, baseProps({ rows: [row], billing: { ...billing, alternativeLink } })))
    await enter('https://pay.grow.link/old')
    expect(alternativeLink).toHaveBeenCalledTimes(1)
  })

  // Value: protects=a link that isn't a Grow payment link is never sent to the server; fails_when=the client-side check is dropped; why_new=carried over from the original alternative link; seam=billing.alternativeLink
  it('rejects a link that is not a Grow payment link', async () => {
    const alternativeLink = vi.fn()
    render(createElement(EditableTable, baseProps({ billing: { ...billing, alternativeLink } })))
    await enter('https://example.com/pay')
    expect(alternativeLink).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/pay\.grow\.link/)
  })
})

describe('EditableTable review answers while stale', () => {
  const reviewRow = { ...cleanRow, review_items: [reviewItem] }
  const stored = { [`${month}:Dana Levy:e1`]: { mode: 'free' } }

  // Value: protects=a stale table cannot save or clear a review answer, like every other per-row edit, and both buttons say why; fails_when=ReviewItem's שמור/נקה stay enabled under sendBlocked, writing the answer under a spelling the next Calculate no longer uses; why_new=review answers were the one edit not covered by the stale lock; seam=none
  it('disables save and clear and writes nothing', async () => {
    const onReviewResolutionChange = vi.fn()
    render(createElement(EditableTable, baseProps({ rows: [reviewRow], sendBlocked: true, reviewResolutions: stored, onReviewResolutionChange })))
    await act(async () => { fireEvent.click(screen.getByText(/\+₪0 extra/)) })
    const save = screen.getByText('שמור')
    const clear = screen.getByText('נקה')
    for (const button of [save, clear]) {
      expect(button.disabled).toBe(true)
      expect(button.title).toBe('Press Calculate again first')
      await act(async () => { fireEvent.click(button) })
    }
    expect(onReviewResolutionChange).not.toHaveBeenCalled()
  })

  it('saves once the table is fresh', async () => {
    const onReviewResolutionChange = vi.fn()
    render(createElement(EditableTable, baseProps({ rows: [reviewRow], reviewResolutions: stored, onReviewResolutionChange })))
    await act(async () => { fireEvent.click(screen.getByText(/\+₪0 extra/)) })
    await act(async () => { fireEvent.click(screen.getByText('שמור')) })
    expect(onReviewResolutionChange).toHaveBeenCalledWith(month, 'Dana Levy', 'e1', { mode: 'free' })
  })
})

describe('EditableTable review panel', () => {
  const second = { ...reviewItem, id: 'e2', start: '2026-03-17T10:00:00Z' }

  // Value: protects=saving the last open review answer closes the panel, so the teacher sees the row settled; fails_when=the panel stays open after שמור (user-reported); why_new=the panel never closed after a save; seam=none
  it('closes once the last open item is saved', async () => {
    const onReviewResolutionChange = vi.fn()
    render(createElement(EditableTable, baseProps({ rows: [{ ...cleanRow, review_items: [reviewItem] }], onReviewResolutionChange })))
    await act(async () => { fireEvent.click(screen.getByText(/1 not counted/)) })
    await act(async () => { fireEvent.click(screen.getByText('שמור')) })
    expect(onReviewResolutionChange).toHaveBeenCalledWith(month, 'Dana Levy', 'e1', { mode: 'prorata' })
    expect(screen.queryByText('שמור')).toBeNull()
  })

  it('stays open while another item still needs an answer', async () => {
    render(createElement(EditableTable, baseProps({ rows: [{ ...cleanRow, review_items: [reviewItem, second] }], onReviewResolutionChange: vi.fn() })))
    await act(async () => { fireEvent.click(screen.getByText(/2 not counted/)) })
    await act(async () => { fireEvent.click(screen.getAllByText('שמור')[0]) })
    expect(screen.getAllByText('שמור')).toHaveLength(2)
  })

  it('stays open with the error when the save fails', async () => {
    const onReviewResolutionChange = vi.fn().mockRejectedValue(new Error('Storage is full'))
    render(createElement(EditableTable, baseProps({ rows: [{ ...cleanRow, review_items: [reviewItem] }], onReviewResolutionChange })))
    await act(async () => { fireEvent.click(screen.getByText(/1 not counted/)) })
    await act(async () => { fireEvent.click(screen.getByText('שמור')) })
    expect(screen.getByText('Storage is full')).toBeTruthy()
    expect(screen.getByText('שמור')).toBeTruthy()
  })
})
