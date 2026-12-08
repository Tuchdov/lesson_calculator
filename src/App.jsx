import { useState, useEffect, useMemo, useRef, useCallback, useLayoutEffect } from 'react'
import { useAuth } from './hooks/useAuth.js'
import { useUserSettings } from './hooks/useUserSettings.js'
import { useCalendarData } from './hooks/useCalendarData.js'
import { useBilling } from './hooks/useBilling.js'
import { normalizeStudentName, currentMonthKey, addStudentMerge, removeStudentMerge } from './lib/calendarPayments.js'
import { loadCalculation, saveCalculation } from './lib/calculationStore.js'
import { loadAmountOverrides, loadLessonOverrides, loadReviewResolutions, loadTierOverrides, loadExcludedStudents, choicesToMaps, mapsToChoices } from './lib/payments.js'
import { attentionCount } from './lib/billing.js'
import { AuthScreen } from './components/AuthScreen.jsx'
import { Sidebar } from './components/Sidebar.jsx'
import { PaymentsPage } from './components/PaymentsPage.jsx'
import { CalculatorPage } from './components/CalculatorPage.jsx'
import { CustomPricesPage } from './components/CustomPricesPage.jsx'
import { SettingsPage } from './components/SettingsPage.jsx'
import styles from './App.module.css'

/**
 * Root component: owns auth, settings and the per-account override stores, and
 * routes between the Payments, Bill this month (calculator), Custom Prices
 * and Settings pages. Payments is the home page.
 * @returns {import('react').ReactNode} The signed-in app, or the sign-in screen.
 */
export default function App() {
  const { accessToken, userEmail, signIn, signOut, error: authError, getValidAccessToken } = useAuth()
  const { settings, saveSettings, isReady, choices, saveInvoiceChoice, choiceConflicts = [], resolveChoice,
    localCopy, applyLocalCopy, keepSavedCopy, revision, syncNotice, retrySync, priceReview, acknowledgePrices } = useUserSettings(userEmail, getValidAccessToken)
  const accountSession = useRef(null)
  useLayoutEffect(() => {
    accountSession.current = { userEmail }
    return () => { accountSession.current = null }
  }, [userEmail])
  const [choosing, setChoosing] = useState(false)
  const [chooseError, setChooseError] = useState(null)
  const [page, setPage] = useState('payments')
  const [config, setConfig] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [amountOverrides, setAmountOverrides] = useState({})
  const [lessonOverrides, setLessonOverrides] = useState({})
  const [reviewResolutions, setReviewResolutions] = useState({})
  const [tierOverrides, setTierOverrides] = useState({})
  const [excludedStudents, setExcludedStudents] = useState({})
  const [month, setMonth] = useState(currentMonthKey)
  // The Payments page's month, separate from the one being billed.
  const [paymentsMonth, setPaymentsMonth] = useState(currentMonthKey)
  // Read here, not in PaymentsPage, so the sidebar can count the notices
  // waiting on the teacher from any page.
  const payments = useBilling(getValidAccessToken, userEmail, paymentsMonth)
  // Payment-link progress per student; kept here (not in CalculatorPage) so a
  // run that is still in flight when you change pages stays visible. The links
  // themselves live in the billing ledger (useBilling).
  const [preparing, setPreparing] = useState(false)
  const [prepareStatus, setPrepareStatus] = useState({})
  // The account the in-memory state belongs to (see resetForAccount).
  const lastEmailRef = useRef(null)
  // Whether the saved per-month choices have replaced this browser's copies.
  const choicesSynced = useRef(false)

  // Guards navigation away from a page with unsaved changes (currently only
  // Custom Prices reports dirty state, e.g. a pending import not yet saved).
  // Confirming discards the flag and switches; cancelling leaves the user
  // exactly where they were, changes intact.
  const handleNavigate = (nextPage) => {
    if (nextPage === page) return
    if (dirty && !window.confirm('You have unsaved changes on this page. Discard them?')) return
    setDirty(false)
    setPage(nextPage)
    if (nextPage === 'payments') void payments.refresh()
  }

  useEffect(() => {
    fetch('/pricing_config.json')
      .then(r => r.json())
      .then(setConfig)
      .catch(() => {})
  }, [])

  // Each account's stores replace the previous account's, which are cleared
  // first so none of its discounts, amounts or links apply meanwhile. A load
  // that finishes after the account changed is discarded, so a slow load for
  // an earlier account can't overwrite the current one's.
  useEffect(() => {
    if (!userEmail) return
    let current = true
    const stores = [
      [loadAmountOverrides, setAmountOverrides, 'amount overrides'],
      [loadLessonOverrides, setLessonOverrides, 'lesson overrides'],
      [loadReviewResolutions, setReviewResolutions, 'review answers'],
      [loadTierOverrides, setTierOverrides, 'price tier overrides'],
      [loadExcludedStudents, setExcludedStudents, 'removed students'],
    ]
    choicesSynced.current = false
    for (const [load, set, label] of stores) {
      set({})
      load(userEmail)
        // This browser's copy shows only until the saved choices arrive.
        .then(value => { if (current && !choicesSynced.current) set(value) })
        .catch(err => console.error(`Failed to load ${label}:`, err))
    }
    return () => { current = false }
  }, [userEmail])

  // Once settings are synced, the saved choices replace this browser's copies
  // (which stay as the offline cache). `choices` is null until then. When the
  // server can't be reached it stays null, unless edits wait in the outbox:
  // then it is the cache with those edits applied.
  useEffect(() => {
    if (!userEmail || !choices) return
    const maps = choicesToMaps(choices)
    choicesSynced.current = true
    let current = true
    queueMicrotask(() => {
      if (!current) return
      setAmountOverrides(maps.amount)
      setLessonOverrides(maps.lesson)
      setTierOverrides(maps.tier)
      setReviewResolutions(maps.review)
      setExcludedStudents(maps.excluded)
    })
    return () => { current = false }
  }, [userEmail, choices])

  /**
   * Saves one per-month choice (payments.js saveChoice): on the server when
   * synced, otherwise in the outbox for the next sync.
   * @param {object} choice kind, month, key and value (null clears it).
   * @param {Function} set Updates that kind's in-memory map.
   * @returns {Promise<void>}
   */
  const handleChoice = async (choice, set) => {
    const active = accountSession.current
    const key = `${choice.month}:${choice.key}`
    const { value: next } = await saveInvoiceChoice(choice)
    if (accountSession.current === active) set(previous => {
      const updated = { ...previous }
      if (next != null) updated[key] = next
      else delete updated[key]
      return updated
    })

  }

  // A Prepare-all run that finishes after a switch to another account must not
  // write the previous account's progress into this one's state.
  const sameAccount = (email) => lastEmailRef.current === email
  const handlePrepareStatusChange = (update) => {
    if (sameAccount(userEmail)) setPrepareStatus(update)
  }
  const handlePreparingChange = (value) => {
    if (sameAccount(userEmail)) setPreparing(value)
  }

  const handleAmountOverrideChange = (month, student, amount) => handleChoice({ kind: 'amount', month, key: student, value: amount }, setAmountOverrides)

  const handleTierOverrideChange = (month, student, tier) => handleChoice({ kind: 'tier', month, key: student, value: tier }, setTierOverrides)

  const handleExcludedStudentChange = (month, student, excluded) => handleChoice({ kind: 'excluded', month, key: student, value: excluded }, setExcludedStudents)

  /**
   * Persists a lesson-count override (or clears it with null) and, if the same
   * account is still signed in, refreshes the in-memory copy.
   * @param {string} month Month key of the invoice.
   * @param {string} student Student name the override is saved under.
   * @param {object | null} counts Replacement lesson counts, or null to clear.
   * @returns {Promise<void>}
   */
  const handleLessonOverrideChange = (month, student, counts) => handleChoice({ kind: 'lesson', month, key: student, value: counts }, setLessonOverrides)

  /**
   * Saves, or clears with null, the answer for one review item (stored under
   * rowPricing.js reviewKey).
   * @param {string} month Month key of the invoice.
   * @param {string} student Student name the answer is saved under.
   * @param {string} itemId Review item (event) id.
   * @param {object | null} resolution {mode, amount?}, or null.
   * @returns {Promise<void>}
   */
  const handleReviewResolutionChange = (month, student, itemId, resolution) => handleChoice({ kind: 'review', month, key: `${student}:${itemId}`, value: resolution }, setReviewResolutions)

  // Updater saves build on the latest saved copy, so quick edits to different
  // students can't overwrite each other through a stale `settings`.
  // `students` is every saved spelling the new rate applies to.
  const handleCustomPriceChange = async (students, prices) => {
    await saveSettings(latest => {
      const custom_prices = { ...latest.custom_prices }
      for (const student of [].concat(students)) custom_prices[student] = prices
      return { ...latest, custom_prices }
    })
  }

  const handleCustomerDetailChange = async (student, details) => {
    await saveSettings(latest => ({
      ...latest,
      customer_details: {
        ...latest.customer_details,
        [student]: { ...latest.customer_details?.[student], ...details },
      },
    }))
  }

  /**
   * Resolves the browser-vs-saved choice; a failed save leaves the banner up.
   * @param {Function} choose applyLocalCopy or keepSavedCopy.
   * @returns {Promise<void>}
   */
  const handleChooseCopy = async choose => {
    if (choosing || (dirty && !window.confirm('You have unsaved changes on this page. Discard them?'))) return
    const active = accountSession.current
    setChoosing(true)
    setChooseError(null)
    try {
      await choose()
      if (accountSession.current === active) setDirty(false)
    } catch (err) {
      if (accountSession.current === active) setChooseError(err?.message || "Couldn't save — please try again.")
    } finally {
      if (accountSession.current === active) setChoosing(false)
    }
  }

  const handleResolveChoice = async (conflict, keepSaved) => {
    if (choosing) return
    const active = accountSession.current
    setChoosing(true)
    setChooseError(null)
    try { await resolveChoice(conflict, keepSaved) } catch (err) {
      if (accountSession.current === active) setChooseError(err.message)
    } finally {
      if (accountSession.current === active) setChoosing(false)
    }
  }

  const effectiveConfig = useMemo(() => {
    if (!config) return config
    const hasCustomDefaults = settings.default_prices?.regular && settings.default_prices?.non_regular
    const hasCustomPhrases = settings.paid_cancellation_phrases != null
    const hasCustomKeywords = settings.cancelled_keywords != null
    const hasLessonKeywords = settings.lesson_keywords != null
    const hasMakeupPhrases = settings.makeup_phrases != null
    const hasMerges = Object.keys(settings.student_merges ?? {}).length > 0
    if (!hasCustomDefaults && !hasCustomPhrases && !hasCustomKeywords && !hasLessonKeywords && !hasMakeupPhrases && !hasMerges) return config
    return {
      ...config,
      ...(hasCustomDefaults ? { prices: settings.default_prices } : {}),
      ...(hasCustomPhrases ? { paid_cancellation_phrases: settings.paid_cancellation_phrases } : {}),
      ...(hasCustomKeywords ? { cancelled_keywords: settings.cancelled_keywords } : {}),
      ...(hasLessonKeywords ? { lesson_keywords: settings.lesson_keywords } : {}),
      ...(hasMakeupPhrases ? { makeup_phrases: settings.makeup_phrases } : {}),
      ...(hasMerges ? { student_merges: settings.student_merges } : {}),
    }
  }, [config, settings.default_prices, settings.paid_cancellation_phrases, settings.cancelled_keywords, settings.lesson_keywords, settings.makeup_phrases, settings.student_merges])

  // The calculation lives here, not in CalculatorPage, so it survives both
  // navigating to Settings / Custom Prices and a forced re-authentication
  // (App stays mounted behind the AuthScreen gate). Amounts are re-derived
  // from live prices on render, so edits made elsewhere still show up.
  const calcConfig = useMemo(() => effectiveConfig && {
    ...effectiveConfig,
    custom_prices: settings.custom_prices,
    customer_details: settings.customer_details,
  }, [effectiveConfig, settings.custom_prices, settings.customer_details])
  const calendar = useCalendarData(getValidAccessToken, calcConfig)
  const { reset: resetCalculation, restore: restoreCalculation, rows: calcRows, summary: calcSummary, calculatedWith } = calendar

  // The last calculation comes back when the site is opened again, with its
  // month, unless a new one was started meanwhile. A load for an earlier
  // account is discarded.
  useEffect(() => {
    if (!userEmail) return
    let current = true
    loadCalculation(userEmail)
      .then(saved => { if (current && saved && restoreCalculation(saved)) setMonth(saved.summary.month) })
      .catch(err => console.error('Failed to load the last calculation:', err))
    return () => { current = false }
  }, [userEmail, restoreCalculation])

  /**
   * Bills `from` as `into` from the calculated month on and recalculates it,
   * so the table shows them as one student straight away. Earlier months keep
   * both rows.
   * @param {string} from The row key of the student merged away.
   * @param {string} into The row key of the student that bills.
   * @returns {Promise<void>}
   */
  const handleMergeStudents = async (from, into) => {
    const mergeMonth = calcSummary?.month ?? month
    let student_merges
    await saveSettings(latest => {
      student_merges = addStudentMerge(latest.student_merges, from, into, mergeMonth)
      return { ...latest, student_merges }
    })
    await calendar.calculate(mergeMonth, { ...calcConfig, student_merges })
  }

  /**
   * Gives a merged calendar name its own row again from the calculated month
   * on and recalculates it. Earlier months stay merged.
   * @param {string} name The merged calendar name.
   * @returns {Promise<void>}
   */
  const handleUnmergeStudent = async (name) => {
    const unmergeMonth = calcSummary?.month ?? month
    let student_merges
    await saveSettings(latest => {
      student_merges = removeStudentMerge(latest.student_merges, name, unmergeMonth)
      return { ...latest, student_merges }
    })
    await calendar.calculate(unmergeMonth, { ...calcConfig, student_merges })
  }
  // Every spelling a row answers to, so an imported price under the plain
  // calendar name (no notes or ages) isn't reported as unmatched.
  const knownStudents = useMemo(() => [...new Set((calendar.rows ?? []).flatMap(r => [r.student, normalizeStudentName(r.student), ...(r.aliases ?? [])]))], [calendar.rows])

  // A re-auth signs the same account back in and keeps the table; a different
  // account must never see the previous one's students.
  const resetForAccount = useCallback(() => {
    resetCalculation()
    setPrepareStatus({})
    setPreparing(false)
  }, [resetCalculation])
  useEffect(() => {
    queueMicrotask(() => { setChoosing(false); setChooseError(null) })
    if (!userEmail) return
    if (lastEmailRef.current && lastEmailRef.current !== userEmail) resetForAccount()
    lastEmailRef.current = userEmail
  }, [userEmail, resetForAccount])

  // Saved under the account it was calculated for (lastEmailRef, updated just
  // above), not the one signing in: on an account switch the rows don't change
  // in that render, and they are cleared before the next account's are shown.
  useEffect(() => {
    const email = lastEmailRef.current
    if (!email || !calcRows || !calcSummary) return
    saveCalculation(email, { rows: calcRows, summary: calcSummary, calculatedWith })
      .catch(err => console.error('Failed to save the calculation:', err))
  }, [calcRows, calcSummary, calculatedWith])

  if (!accessToken) {
    return <AuthScreen onSignIn={signIn} error={authError} />
  }

  if (!config || !isReady) {
    return (
      <div className={styles.loading}>
        <span className={styles.spinner} />
        Loading…
      </div>
    )
  }

  return (
    <div className={styles.shell}>
      <Sidebar page={page} onNavigate={handleNavigate} userEmail={userEmail} onSignOut={signOut} attention={attentionCount(payments.data)} />
      <main className={styles.main}>
        {syncNotice && <p className={styles.notice} role="alert">{syncNotice} {retrySync && <button type="button" onClick={retrySync}>Retry sync</button>}</p>}
        {choiceConflicts.length > 0 && (
          <section className={styles.notice} aria-label="Monthly choices to review">
            <p>Review these monthly choices before issuing the affected invoices.</p>
            {choiceConflicts.map(conflict => {
              const saved = choices?.find(row => row.month === conflict.month && row.kind === conflict.kind && row.key === conflict.key)
              return <div key={conflict.id}>
                <p>{conflict.month} · {conflict.key} · {({
                  amount: 'Adjusted amount', lesson: 'Lesson counts', tier: 'Discount', review: 'Review answer', excluded: 'Excluded student',
                })[conflict.kind]}</p>
                <p>Saved: {saved?.value == null ? 'cleared' : JSON.stringify(saved.value)} · Other edit: {conflict.value == null ? 'cleared' : JSON.stringify(conflict.value)}</p>
                <div className={styles.noticeActions}>
                  <button type="button" disabled={choosing} onClick={() => handleResolveChoice({ ...conflict, baseRevision: saved?.revision ?? 0 }, true)}>Keep saved choice</button>
                  <button type="button" disabled={choosing} onClick={() => handleResolveChoice({ ...conflict, baseRevision: saved?.revision ?? 0 }, false)}>Use other edit</button>
                </div>
              </div>
            })}
            {!localCopy && chooseError && <p role="alert">{chooseError}</p>}
          </section>
        )}
        {priceReview && !priceReview.reviewed && page !== 'calculator' &&
          <p className={styles.notice} role="status">Imported prices were rounded to agorot. <button type="button" onClick={() => handleNavigate('calculator')}>Review changed prices</button></p>}
        {localCopy && (
          <div className={styles.notice} role="status">
            <p>
              This browser had different settings from the ones saved for your
              account. The saved ones are in use; this browser's are kept here
              until you choose.
            </p>
            <div className={styles.noticeActions}>
              <button className={styles.noticePrimary} onClick={() => handleChooseCopy(applyLocalCopy)} disabled={choosing}>Use this browser's settings</button>
              <button className={styles.noticeSecondary} onClick={() => handleChooseCopy(keepSavedCopy)} disabled={choosing}>Keep saved settings</button>
            </div>
            {chooseError && <p role="alert">{chooseError}</p>}
          </div>
        )}
        {page === 'payments' && (
          <PaymentsPage
            key={userEmail}
            billing={payments}
            defaultMessage={settings.default_message}
            defaultInvoiceDescription={settings.default_invoice_description}
            month={paymentsMonth}
            onMonthChange={setPaymentsMonth}
            customerDetails={settings.customer_details}
            onCustomerDetailChange={handleCustomerDetailChange}
            onNavigate={handleNavigate}
          />
        )}
        {page === 'calculator' && (
          <CalculatorPage
            key={userEmail}
            userEmail={userEmail}
            getAccessToken={getValidAccessToken}
            config={effectiveConfig}
            calendar={calendar}
            month={month}
            onMonthChange={setMonth}
            customPrices={settings.custom_prices}
            onCustomPriceChange={handleCustomPriceChange}
            customerDetails={settings.customer_details}
            onCustomerDetailChange={handleCustomerDetailChange}
            defaultMessage={settings.default_message}
            defaultInvoiceDescription={settings.default_invoice_description}
            previewImage={settings.preview_image}
            amountOverrides={amountOverrides}
            onAmountOverrideChange={handleAmountOverrideChange}
            tierOverrides={tierOverrides}
            onTierOverrideChange={handleTierOverrideChange}
            lessonOverrides={lessonOverrides}
            onLessonOverrideChange={handleLessonOverrideChange}
            excludedStudents={excludedStudents}
            onExcludedStudentChange={handleExcludedStudentChange}
            preparing={preparing}
            onPreparingChange={handlePreparingChange}
            prepareStatus={prepareStatus}
            onPrepareStatusChange={handlePrepareStatusChange}
            reviewResolutions={reviewResolutions}
            onReviewResolutionChange={handleReviewResolutionChange}
            choiceConflicts={choiceConflicts}
            priceReview={priceReview}
            onAcknowledgePrices={acknowledgePrices}
            onMergeStudents={handleMergeStudents}
            onUnmergeStudent={handleUnmergeStudent}
          />
        )}
        {page === 'custom-prices' && (
          <CustomPricesPage
            key={revision}
            settings={settings}
            onSave={saveSettings}
            availableStudents={knownStudents}
            onDirtyChange={setDirty}
          />
        )}
        {page === 'settings' && (
          <SettingsPage
            key={revision}
            config={config}
            settings={settings}
            onSave={saveSettings}
            onDirtyChange={setDirty}
            getAccessToken={getValidAccessToken}
            exportData={() => ({ exportedAt: new Date().toISOString(), settings, choices: mapsToChoices({ amount: amountOverrides, lesson: lessonOverrides, tier: tierOverrides, review: reviewResolutions, excluded: excludedStudents }) })}
          />
        )}
      </main>
    </div>
  )
}
