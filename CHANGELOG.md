# Changelog

## [Unreleased]

### Added
- Payments is the new home page: the outstanding total, then who is overdue, to check, or waiting for the chosen month, with no Calculate needed. Each row offers one next step: Remind over WhatsApp (with the payment link when ready, or the text to copy), Mark paid in cash or by bank transfer (part payments allowed), Review, or Add phone.
- Billing notices (unmatched Grow reports, Make acknowledgements, old payment links) sit in one Needs attention panel on Payments, with a count on the nav item.
- Save invoices and review paid, unpaid, and carried balances in a durable billing ledger.
- Keep settings (prices, contacts, messages, invoice text, merges) and per-month choices in the database, so they follow the teacher to any browser or device; this browser's setup moves over on first sign-in (migration 004).
- Export my settings: download everything saved for the account as a JSON backup.
- Merging students in the calculator also links the names in billing; a merged name with its own saved balance stays separate until the teacher decides. Undoing a merge offers to unlink the name, and Manage payments can unlink any linked name.
- Changes made while the server can't be reached are kept in this browser and sent on the next sync; a settings change made on an outdated copy is offered for the teacher to choose, on every page and across reloads.
- Record cash or bank payments, checked Grow reports, charge adjustments, and verified refunds.
- Review historical links and recover payment requests after interrupted creation.

### Changed
- The calculator is now Bill this month, with a three-step header (Count lessons, Review & save, Send links) and one main button per step. Refresh payments moved to the Payments page; the Earlier balance and Payment status columns left the table, and Remaining is now Still owed.
- Plainer billing words: Mark paid, Correct a payment, Link another calendar name, Check, Not billed yet.
- Darker green and amber chip text, so every status chip reads at 4.5:1 contrast or better; nav icons are line icons instead of emoji.
- Prepare payment links in batches with one Google identity check and prevent overlapping active requests for a student.
- Export saved balances and payment status, or download a lesson-only estimate when billing is unavailable or unsaved.
- Keep live collection disabled until the billing database and payment integration are configured and reviewed.
- Ledger links keep the payer and student names, payment profile, custom invoice text, lesson count and WhatsApp preview photo, and are sent through the signed `/api/pay` page (migration 003).
- A ready link made with different payment details is held until it is closed in Grow, instead of being sent.
- Saving a month waits until review items, name conflicts and a stale calculation are resolved; removed students stay out of the table.

## [0.1.0] — 2026-07-01

### Added
- **WhatsApp payment-request integration** — send payment summaries to students directly from the calculator table
  - Green "📱 שלח" chip in dedicated WhatsApp column when a phone is saved; sends pre-filled Hebrew message via wa.me
  - Amber "📱 הוסף טלפון" chip when phone is missing; expands inline row for phone entry without leaving the page
  - Israeli phone format validation (05X-XXXXXXX) at input time
  - Pre-filled message includes student name, Hebrew month name, amount, and `[קישור לתשלום]` placeholder
  - Phone numbers stored per-student under `customer_details` in user settings (localStorage, keyed by email hash)
  - Phone field on Custom Prices page for bulk phone entry and editing
  - Full backward compatibility: existing settings without `customer_details` are back-filled on load
- **New utility library** `src/lib/whatsapp.js` — `validateIsraeliPhone`, `formatPhoneForWhatsApp`, `buildPaymentMessage`, `buildWhatsAppUrl`

### Changed
- Default settings now include `customer_details: {}` alongside `custom_prices: {}`
- Calculator table is now 7 columns (added WhatsApp column)

### Tests
- 19 unit tests for WhatsApp utilities (phone validation, URL format, Hebrew month map, edge cases)
- 5 unit tests for settings persistence (defaults, round-trip, backward compat, corrupt JSON)
