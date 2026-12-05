import { createElement } from 'react'
import { Blob as NodeBlob } from 'node:buffer'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { CalculatorPage } from '../../src/components/CalculatorPage.jsx'
import { linkInputs } from '../../src/lib/payments.js'
import { useBilling } from '../../src/hooks/useBilling.js'
vi.mock('../../src/hooks/useBilling.js', () => ({ useBilling: vi.fn() }))
const student = {
  id: 'student123', name: 'Alice Smith', aliases: ['Alice Smith'], revision: 2,
  currentAgorot: 30000, currentVersion: 1, paidAgorot: 10000, priorAgorot: 20000, remainingAgorot: 50000,
  invoices: [{ id: 'invoice123', month: '2026-08', chargeAgorot: 30000, version: 1 }],
  pending: [], payments: [], legacy: [], hold: null,
  request: { id: 'request123', requestId: 'client123', state: 'ready', reusable: true, link: 'https://pay.example/link', inputs: linkInputs({ payerName: 'Alice Smith', lessonStudent: 'Alice Smith', phone: '0501234567' }) },
}
const config = { prices: { regular: { 60: 300, 45: 150, 30: 100 }, non_regular: { 60: 300, 45: 150, 30: 100 } } }
// App owns the calculation and hands it to the page (see App.jsx).
const calendar = rows => ({ rows, summary: { month: '2026-08' }, loading: false, error: null, calculate: vi.fn(), calculatedWith: config })
const aliceLesson = { student: 'Alice Smith', student_type: 'regular', lessons_60: 1, lessons_45: 0, lessons_30: 0 }
const props = { userEmail: 'teacher@example.com', getAccessToken: async () => 'token', config, calendar: calendar([aliceLesson]), month: '2026-08', onMonthChange: vi.fn(), customerDetails: { 'Alice Smith': { full_name: 'Alice Smith', phone: '0501234567' } } }
function fixture(overrides = {}) {
  return { data: { month: '2026-08', mode: 'live', recovery: false, students: [student], ...overrides }, loading: false, error: null, refresh: vi.fn(), action: vi.fn() }
}

beforeEach(() => {
  vi.clearAllMocks()
  useBilling.mockReturnValue(fixture())
})
describe('calculator billing', () => {
  it('sends the full remaining balance including prior debt in WhatsApp', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    render(createElement(CalculatorPage, props))
    expect(screen.getByText('Saved outstanding: ₪500.00')).toBeTruthy()
    expect(screen.getByText('₪500.00')).toBeTruthy()
    expect(screen.queryByText(/Earlier balance/)).toBeNull()
    fireEvent.click(screen.getByText('📱 שלח'))
    const url = new URL(open.mock.calls[0][0])
    expect(url.searchParams.get('text')).toContain('500')
    expect(url.searchParams.get('text')).toContain('https://pay.example/link')
  })
  it('shows students with previous debt even if no calendar lessons were found', () => {
    useBilling.mockReturnValue(fixture({ students: [{ ...student, currentVersion: null, currentAgorot: 0, invoices: [{ id: 'earlier', month: '2026-07', chargeAgorot: 20000 }], remainingAgorot: 20000, request: null }] }))
    render(createElement(CalculatorPage, { ...props, calendar: calendar([]) }))
    expect(screen.getByText('Alice Smith')).toBeTruthy()
    expect(screen.getByText('Saved outstanding: ₪200.00')).toBeTruthy()
    expect(screen.getByText('🔗 הכן קישור').disabled).toBe(false)
  })
  it('blocks stale payment links while preserving CSV export of unsaved lesson estimates', async () => {
    const createObjectURL = vi.fn(() => 'blob:estimate')
    const OriginalURL = URL
    vi.stubGlobal('URL', class extends OriginalURL { static createObjectURL = createObjectURL; static revokeObjectURL = vi.fn() })
    vi.stubGlobal('Blob', NodeBlob)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    render(createElement(CalculatorPage, { ...props, amountOverrides: { '2026-08:Alice Smith': 400 } }))
    expect(screen.getByText('📱 שלח').disabled).toBe(true)
    expect(screen.getByText('Download CSV').disabled).toBe(false)
    fireEvent.click(screen.getByText('Download CSV'))
    const csv = await createObjectURL.mock.calls[0][0].text()
    expect(csv).toContain('400')
    expect(csv).not.toContain('prior_balance')
    expect(csv).not.toContain('payment_status')
    expect(screen.getByText(/Charge differs from saved invoice/)).toBeTruthy()
  })
  it('does not present an unavailable payment status as unpaid', () => {
    useBilling.mockReturnValue({ data: null, error: 'Database unavailable', loading: false, refresh: vi.fn() })
    render(createElement(CalculatorPage, props))
    expect(screen.getByText('Status unavailable')).toBeTruthy()
    expect(screen.getByText('Prepare all links').disabled).toBe(true)
    expect(screen.queryByText('Unpaid')).toBeNull()
    expect(screen.getByText('Download CSV').disabled).toBe(false)
  })
  it('blocks collection while a payment report awaits confirmation', () => {
    useBilling.mockReturnValue(fixture({ students: [{ ...student, hold: 'Check Grow', pending: [{ id: 'event123', transactionId: 'txn123', statusCode: '2', amountAgorot: 50000 }] }] }))
    render(createElement(CalculatorPage, props))
    expect(screen.getByText('Check')).toBeTruthy()
    expect(screen.getByText('📱 שלח').disabled).toBe(true)
  })

  // Opens Dani's ⇄ panel and merges Dani into Alice Smith.
  async function mergeDaniIntoAlice(props) {
    render(createElement(CalculatorPage, props))
    fireEvent.click(screen.getByLabelText('Merge Dani with another student'))
    fireEvent.change(screen.getByLabelText('Bill Dani as:'), { target: { value: 'Alice Smith' } })
    await act(async () => { fireEvent.click(screen.getByText('מזג')) })
  }
  const daniLesson = { student: 'Dani', student_type: 'regular', lessons_60: 1, lessons_45: 0, lessons_30: 0 }

  // Value: protects=a calculator merge also links the merged name in billing, so the merged student's later invoices and payments land on one record; fails_when=the merge only changes the table and billing keeps two students; why_new=merges now reach the ledger; seam=useBilling.action
  it('links a merged name with no billing of its own to the student it now bills as', async () => {
    const billing = fixture()
    useBilling.mockReturnValue(billing)
    const onMergeStudents = vi.fn(async () => {})
    await mergeDaniIntoAlice({ ...props, calendar: calendar([aliceLesson, daniLesson]), onMergeStudents })
    expect(onMergeStudents).toHaveBeenCalledWith('Dani', 'Alice Smith')
    expect(billing.action).toHaveBeenCalledWith('addAlias', { studentId: 'student123', alias: 'Dani' })
  })

  // Value: protects=money saved under the merged name is never moved silently; the teacher is told and decides; fails_when=the merge links or combines two students that both have balances; why_new=merges now reach the ledger; seam=useBilling.action
  it('leaves a merged name with its own saved balance separate and says so', async () => {
    const dani = { ...student, id: 'student456', name: 'Dani', aliases: ['Dani'], remainingAgorot: 15000, request: null }
    const billing = fixture({ students: [student, dani] })
    useBilling.mockReturnValue(billing)
    await mergeDaniIntoAlice({ ...props, calendar: calendar([aliceLesson, daniLesson]), onMergeStudents: vi.fn(async () => {}) })
    expect(billing.action).not.toHaveBeenCalled()
    expect(screen.getByText(/Dani has its own saved billing \(₪150\.00 still owed\)/)).toBeTruthy()
  })

  // Value: protects=undoing a merge can also undo its billing link, so the name stops billing as the other student; fails_when=the alias stays forever with no way to drop it, or is dropped without asking; why_new=review finding #7; seam=useBilling.action
  it('offers to unlink a merged name from billing when the merge is undone', async () => {
    const billing = fixture({ students: [{ ...student, aliases: ['Alice Smith', 'Dani'] }] })
    useBilling.mockReturnValue(billing)
    const onUnmergeStudent = vi.fn(async () => {})
    render(createElement(CalculatorPage, { ...props, calendar: calendar([{ ...aliceLesson, merged_names: ['Dani'] }]), onUnmergeStudent }))
    fireEvent.click(screen.getByLabelText('Merge Alice Smith with another student'))
    await act(async () => { fireEvent.click(screen.getByText('הפרד')) })
    expect(onUnmergeStudent).toHaveBeenCalledWith('Dani')
    expect(billing.action).not.toHaveBeenCalled()
    expect(screen.getByText(/Dani is still linked to Alice Smith's billing/)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByText('Unlink from billing')) })
    expect(billing.action).toHaveBeenCalledWith('removeAlias', { studentId: 'student123', alias: 'Dani' })
  })
})
