import { createElement } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EditableTable } from '../../src/components/EditableTable.jsx'
import { requestPaymentLink } from '../../src/lib/paymentLinkClient.js'
import { linkInputs } from '../../src/lib/payments.js'

vi.mock('../../src/lib/paymentLinkClient.js', () => ({ requestPaymentLink: vi.fn() }))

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
const cleanRow = {
  student: 'Dana Levy', aliases: [], name_conflicts: [], student_type: 'regular',
  lessons_60: 1, lessons_45: 0, lessons_30: 0, amount_due: 200, review_items: [],
}
const customerDetails = { 'Dana Levy': { phone: '050-1234567' } }
const PREPARE = '🔗 הכן קישור'

function baseProps(overrides = {}) {
  return {
    rows: [cleanRow], config, month, customerDetails,
    getAccessToken: vi.fn(), onRowStatusChange: vi.fn(), onPaymentLinkChange: vi.fn(),
    prepareStatus: {}, paymentLinks: {}, reviewResolutions: {}, sendBlocked: false,
    ...overrides,
  }
}

// Clicks every button in the table (send, regenerate, chips) so no path that
// could mint a link is left untried.
async function clickEverything() {
  for (const button of screen.queryAllByRole('button')) {
    await act(async () => { fireEvent.click(button) })
  }
}

beforeEach(() => {
  requestPaymentLink.mockReset().mockResolvedValue('https://pay.example/1')
  vi.spyOn(window, 'open').mockImplementation(() => null)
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
    expect(requestPaymentLink).not.toHaveBeenCalled()
    expect(window.open).not.toHaveBeenCalled()

    const props = baseProps(unblocked)
    rerender(createElement(EditableTable, props))
    await act(async () => { fireEvent.click(screen.getByText(PREPARE)) })
    expect(requestPaymentLink).toHaveBeenCalledTimes(1)
    expect(requestPaymentLink).toHaveBeenCalledWith(props.getAccessToken, expect.objectContaining({
      studentName: 'Dana Levy', phone: '050-1234567', amount: 200, month,
    }))
  })
})

describe('EditableTable with a ready link', () => {
  const omer = { ...cleanRow, student: 'Omer Paz' }
  const details = { 'Omer Paz': { phone: '050-5678901', full_name: 'Rina Paz' } }
  const readyLinks = {
    [`${month}:Omer Paz`]: {
      link: 'https://pay.example/omer', amount: 200,
      inputs: linkInputs({ payerName: 'Rina Paz', phone: '050-5678901', lessonStudent: 'Omer Paz' }),
    },
  }
  const props = overrides => baseProps({
    rows: [omer], customerDetails: details, paymentLinks: readyLinks,
    defaultMessage: 'שלום {payer}, {student}: ₪{amount} {link}', onCustomPriceChange: vi.fn(), ...overrides,
  })

  // Value: protects=a stale table keeps a ready link's WhatsApp and ↻ buttons and the inline price edit locked, says why, and once fresh sends a message greeting the payer; fails_when=sendBlocked only guards the prepare path, the edit lock is dropped, or {student} turns back into the lesson student; why_new=the ready-link branch and edit lock had no test; seam=none
  it('pauses send, regenerate and edits while stale, then sends to the payer', async () => {
    const blocked = props({ sendBlocked: true })
    const { rerender } = render(createElement(EditableTable, blocked))
    const send = screen.getByText('📱 שלח')
    expect(send.disabled).toBe(true)
    expect(send.title).toBe('Press Calculate again first')
    expect(screen.getByText('↻').disabled).toBe(true)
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
    expect(requestPaymentLink).not.toHaveBeenCalled()
    expect(blocked.onCustomPriceChange).not.toHaveBeenCalled()

    rerender(createElement(EditableTable, props()))
    await act(async () => { fireEvent.click(screen.getByText('📱 שלח')) })
    expect(requestPaymentLink).not.toHaveBeenCalled()
    const url = new URL(window.open.mock.calls[0][0])
    expect(url.searchParams.get('text')).toBe('שלום Rina Paz, Rina Paz: ₪200 https://pay.example/omer')
  })
})

it.each(['success', 'failure'])('blocks competing actions while saving an alternative link and clears progress on %s', async outcome => {
  let resolveRequest, rejectRequest
  requestPaymentLink.mockReturnValue(new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject }))
  const inputs = linkInputs({ payerName: 'Dana Levy', phone: '050-1234567', lessonStudent: 'Dana Levy' })
  const props = baseProps({ paymentLinks: { [`${month}:Dana Levy`]: { link: 'https://old.example/link', amount: 200, inputs } } })
  render(createElement(EditableTable, props))
  fireEvent.click(screen.getByText('קישור חלופי'))
  fireEvent.change(screen.getByLabelText('קישור Grow חלופי:'), { target: { value: 'https://pay.grow.link/replacement' } })
  await act(async () => { fireEvent.click(screen.getByText('שמור')) })
  // This shared status also excludes the invoice from Prepare all links.
  expect(props.onRowStatusChange).toHaveBeenLastCalledWith('Dana Levy', 'loading')
  for (const label of ['📱 שלח', '↻', 'קישור חלופי']) {
    const button = screen.getByText(label)
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
  }
  expect(requestPaymentLink).toHaveBeenCalledTimes(1)
  expect(window.open).not.toHaveBeenCalled()
  await act(async () => {
    if (outcome === 'success') resolveRequest('https://calc.example.com/api/pay?replacement')
    else rejectRequest(new Error('Wrapping failed'))
  })
  expect(props.onRowStatusChange).toHaveBeenLastCalledWith('Dana Levy', null)
  expect(screen.getByText('📱 שלח').disabled).toBe(false)
  if (outcome === 'failure') {
    expect(screen.getByRole('alert').textContent).toBe('Wrapping failed')
    expect(props.onPaymentLinkChange).not.toHaveBeenCalled()
  }
})

it('saves the wrapped alternative link and sends it in WhatsApp', async () => {
  const onPaymentLinkChange = vi.fn().mockResolvedValue(undefined)
  const wrapped = 'https://calc.example.com/api/pay?g=alternative&t=title&s=signature'
  requestPaymentLink.mockResolvedValue(wrapped)
  const props = baseProps({ onPaymentLinkChange, defaultMessage: 'Pay here: {link}' })
  const { rerender } = render(createElement(EditableTable, props))
  fireEvent.click(screen.getByText('קישור חלופי'))
  fireEvent.change(screen.getByLabelText('קישור Grow חלופי:'), { target: { value: 'https://pay.grow.link/alternative' } })
  await act(async () => { fireEvent.click(screen.getByText('שמור')) })
  expect(requestPaymentLink).toHaveBeenCalledWith(props.getAccessToken, expect.objectContaining({ alternativeLink: 'https://pay.grow.link/alternative', month }))
  expect(onPaymentLinkChange).toHaveBeenCalledWith(month, 'Dana Levy', wrapped, 200, expect.any(String))
  const inputs = onPaymentLinkChange.mock.calls[0][4]
  rerender(createElement(EditableTable, { ...props, paymentLinks: { [`${month}:Dana Levy`]: { link: wrapped, amount: 200, inputs } } }))
  fireEvent.click(screen.getByText('📱 שלח'))
  expect(new URL(window.open.mock.calls[0][0]).searchParams.get('text')).toBe(`Pay here: ${wrapped}`)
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
    expect(onReviewResolutionChange).toHaveBeenCalledWith(`${month}:Dana Levy:e1`, { mode: 'free' })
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
    expect(onReviewResolutionChange).toHaveBeenCalledWith(`${month}:Dana Levy:e1`, { mode: 'prorata' })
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
