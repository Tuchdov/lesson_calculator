import { createElement } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from './deferred.js'
import { loadTierOverrides } from '../../src/lib/payments.js'
import { setRemoteChoice } from '../../src/lib/settingsClient.js'
import { loadCalculation, saveCalculation } from '../../src/lib/calculationStore.js'
import App from '../../src/App.jsx'

const auth = vi.hoisted(() => ({ userEmail: 'a@example.com' }))
const calc = vi.hoisted(() => ({ rows: null, summary: null, calculatedWith: null, restore: null, calculate: null }))
const userSettings = vi.hoisted(() => ({ settings: { custom_prices: {}, customer_details: {}, default_prices: {} }, saveSettings: null }))
const page = vi.hoisted(() => ({ props: null }))
const billing = vi.hoisted(() => ({ data: null }))

vi.mock('../../src/hooks/useAuth.js', () => ({
  useAuth: () => ({ accessToken: 'token', userEmail: auth.userEmail, signIn() {}, signOut() {}, error: null, getValidAccessToken: async () => 'token' }),
}))
vi.mock('../../src/hooks/useUserSettings.js', () => ({
  useUserSettings: () => ({ settings: userSettings.settings, choices: userSettings.choices, saveInvoiceChoice: async choice => {
    if (userSettings.choices) await setRemoteChoice(async () => 'token', auth.userEmail, choice)
    return choice
  }, saveSettings: (...args) => userSettings.saveSettings?.(...args), isReady: true }),
}))
vi.mock('../../src/lib/settingsClient.js', () => ({ setRemoteChoice: vi.fn(async () => ({ saved: true })) }))
vi.mock('../../src/hooks/useCalendarData.js', () => ({
  useCalendarData: () => ({ rows: calc.rows, summary: calc.summary, loading: false, error: null, calculate: (...args) => calc.calculate?.(...args), reset() {}, restore: calc.restore, calculatedWith: calc.calculatedWith }),
}))
vi.mock('../../src/lib/payments.js', async importOriginal => ({
  ...(await importOriginal()),
  loadAmountOverrides: vi.fn(async () => ({})),
  loadLessonOverrides: vi.fn(async () => ({})),
  loadReviewResolutions: vi.fn(async () => ({})),
  loadTierOverrides: vi.fn(),
}))
vi.mock('../../src/hooks/useBilling.js', () => ({
  useBilling: () => ({ data: billing.data, loading: false, error: null, refresh() {}, action() {} }),
}))
vi.mock('../../src/components/PaymentsPage.jsx', () => ({
  PaymentsPage: () => createElement('h2', null, 'Payments page'),
}))
// Shows the tier overrides and the month App hands the calculator, and keeps
// its props so tests can call its handlers.
vi.mock('../../src/components/CalculatorPage.jsx', () => ({
  CalculatorPage: (props) => {
    page.props = props
    return createElement('div', null,
      createElement('output', { 'data-testid': 'tiers' }, JSON.stringify(props.tierOverrides)),
      createElement('output', { 'data-testid': 'month' }, props.month))
  },
}))

/**
 * Renders App and opens Bill this month (Payments is the home page).
 * @returns {Promise<object>} The render result.
 */
async function renderCalculator() {
  const result = render(createElement(App))
  fireEvent.click(await screen.findByRole('button', { name: 'Bill this month' }))
  return result
}

beforeEach(() => { userSettings.choices = null })

describe('App navigation', () => {
  beforeEach(() => {
    auth.userEmail = 'a@example.com'
    Object.assign(calc, { rows: null, summary: null, calculatedWith: null, restore: vi.fn(() => false) })
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ prices: {} }) })))
    loadTierOverrides.mockResolvedValue({})
    billing.data = null
  })

  // Value: protects=the teacher lands on who owes what, and sees waiting billing notices from any page; fails_when=the default page reverts to the calculator or the badge count drops notices; why_new=payments-first redesign; seam=useBilling mock
  it('opens on Payments and badges the notices that need attention', async () => {
    billing.data = { month: '2026-11', unmatchedReports: 3, integrationNotices: [{ id: 'j1' }], students: [] }
    render(createElement(App))
    expect(await screen.findByText('Payments page')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Payments, 2 notices need attention' }).getAttribute('aria-current')).toBe('page')
    fireEvent.click(screen.getByRole('button', { name: 'Bill this month' }))
    expect(await screen.findByTestId('month')).toBeTruthy()
  })
})

describe('App per-account stores', () => {
  beforeEach(() => {
    auth.userEmail = 'a@example.com'
    Object.assign(calc, { rows: null, summary: null, calculatedWith: null, restore: vi.fn(() => false) })
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ prices: {} }) })))
    loadTierOverrides.mockResolvedValue({})
  })

  it('shows a remotely saved choice and retains other choices when the browser store is blocked', async () => {
    userSettings.choices = [{ month: '2026-03', kind: 'tier', key: 'Noa', value: 'regular' }]
    await renderCalculator()
    await vi.waitFor(() => expect(page.props.tierOverrides).toEqual({ '2026-03:Noa': 'regular' }))
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    await act(() => page.props.onTierOverrideChange('2026-03', 'Dana', 'regular'))
    expect(setRemoteChoice).toHaveBeenCalledWith(expect.any(Function), 'a@example.com', { month: '2026-03', kind: 'tier', key: 'Dana', value: 'regular' })
    expect(page.props.tierOverrides).toEqual({ '2026-03:Noa': 'regular', '2026-03:Dana': 'regular' })
    await act(() => page.props.onTierOverrideChange('2026-03', 'Dana', null))
    expect(page.props.tierOverrides).toEqual({ '2026-03:Noa': 'regular' })
    read.mockRestore()
    write.mockRestore()
  })

  // Value: protects=a discount granted under one account never prices another account's invoices; fails_when=a slow load for the earlier account resolves after the switch and its overrides replace the current account's; why_new=account switch race; seam=payments.js loaders
  it('discards a load that finishes after the account changed', async () => {
    const first = deferred()
    const second = deferred()
    loadTierOverrides.mockImplementation(email => (email === 'a@example.com' ? first : second).promise)

    const { rerender } = await renderCalculator()
    await screen.findByTestId('tiers')

    auth.userEmail = 'b@example.com'
    rerender(createElement(App))
    await act(async () => second.resolve({ '2026-03:Bob': 'regular' }))
    await act(async () => first.resolve({ '2026-03:Alice': 'regular' }))
    // The calculator remounts per account, so look the output up again.
    expect(JSON.parse(screen.getByTestId('tiers').textContent)).toEqual({ '2026-03:Bob': 'regular' })
  })

  // Value: protects=the earlier account's overrides stop applying the moment the account changes, not when the new load finishes; fails_when=state is only replaced on load; why_new=account switch race; seam=payments.js loaders
  it("clears the earlier account's overrides while the new one loads", async () => {
    const second = deferred()
    loadTierOverrides.mockImplementation(async email => (email === 'a@example.com' ? { '2026-03:Alice': 'regular' } : second.promise))

    const { rerender } = await renderCalculator()
    await vi.waitFor(async () => expect(JSON.parse((await screen.findByTestId('tiers')).textContent)).toEqual({ '2026-03:Alice': 'regular' }))

    auth.userEmail = 'b@example.com'
    rerender(createElement(App))
    // The calculator remounts per account, so look the output up again.
    expect(JSON.parse(screen.getByTestId('tiers').textContent)).toEqual({})
  })
})

describe('App saved calculation', () => {
  const saved = {
    rows: [{ student: 'Alice', student_type: 'regular', lessons_60: 1, lessons_45: 0, lessons_30: 0, review_items: [] }],
    summary: { month: '2025-11', students: 1, total_amount_due: 200 },
    calculatedWith: null,
  }

  beforeEach(() => {
    auth.userEmail = 'a@example.com'
    Object.assign(calc, { rows: null, summary: null, calculatedWith: null, restore: vi.fn(() => true) })
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ prices: {} }) })))
    loadTierOverrides.mockResolvedValue({})
  })

  // Value: protects=reopening the site shows the account's last calculation and its month; fails_when=App never loads the saved calculation or leaves the month picker on today; why_new=calculations now survive closing the site; seam=localStorage via calculationStore
  it('restores the last calculation and its month on sign-in', async () => {
    await saveCalculation('a@example.com', saved)
    await renderCalculator()
    await vi.waitFor(() => expect(calc.restore).toHaveBeenCalledWith(saved))
    await vi.waitFor(() => expect(screen.getByTestId('month').textContent).toBe('2025-11'))
  })

  // Value: protects=a calculated table is saved for the account it belongs to, so it's there after a reload; fails_when=App doesn't persist rows, or saves them under another account; why_new=calculations now survive closing the site; seam=localStorage via calculationStore
  it('saves the calculated table for the signed-in account', async () => {
    Object.assign(calc, { rows: saved.rows, summary: saved.summary })
    await renderCalculator()
    await vi.waitFor(async () => expect(await loadCalculation('a@example.com')).toEqual(saved))
    expect(await loadCalculation('b@example.com')).toBeNull()
  })
})

describe('App student merges', () => {
  beforeEach(() => {
    auth.userEmail = 'a@example.com'
    Object.assign(calc, {
      rows: [], summary: { month: '2026-03', students: 0, total_amount_due: 0 }, calculatedWith: null,
      restore: vi.fn(() => false), calculate: vi.fn(async () => {}),
    })
    userSettings.saveSettings = vi.fn(async update => { if (typeof update === 'function') update(userSettings.settings) })
    userSettings.settings = { custom_prices: {}, customer_details: {}, default_prices: {}, student_merges: {} }
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ prices: {} }) })))
    loadTierOverrides.mockResolvedValue({})
  })

  // Value: protects=a merge or unmerge starts at the month on screen, so months before it keep billing as they were; fails_when=App drops the month and the change is saved undated or for another month; why_new=merges now record months; seam=useUserSettings/useCalendarData mocks
  it('merges and unmerges from the calculated month on', async () => {
    const { rerender } = await renderCalculator()
    await screen.findByTestId('month')
    await act(() => page.props.onMergeStudents('Dani', 'Daniel Cohen'))
    // Saves are updaters, applied to the latest saved copy.
    const merged = userSettings.saveSettings.mock.calls[0][0](userSettings.settings).student_merges
    expect(merged).toEqual({ Dani: [{ into: 'Daniel Cohen', from: '2026-03' }] })
    expect(calc.calculate).toHaveBeenCalledWith('2026-03', expect.objectContaining({ student_merges: merged }))

    userSettings.settings = { ...userSettings.settings, student_merges: { Dan: [{ into: 'Daniel Cohen', from: '2026-01' }] } }
    rerender(createElement(App))
    await act(() => page.props.onUnmergeStudent('Dan'))
    expect(userSettings.saveSettings.mock.calls[1][0](userSettings.settings).student_merges).toEqual({ Dan: [{ into: 'Daniel Cohen', from: '2026-01', until: '2026-03' }] })
  })
})
