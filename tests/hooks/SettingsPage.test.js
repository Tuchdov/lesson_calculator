import { createElement } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from './deferred.js'

const upload = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../src/lib/previewImageClient.js', () => ({ uploadPreviewImage: upload.fn }))

const { SettingsPage } = await import('../../src/components/SettingsPage.jsx')

const OLD = 'https://abc.public.blob.vercel-storage.com/preview/photo-old.jpg'
const NEW = 'https://abc.public.blob.vercel-storage.com/preview/photo-new.jpg'
const config = { prices: { regular: { '60': 260, '45': 210, '30': 190 }, non_regular: { '60': 280, '45': 230, '30': 210 } } }

it('previews a sample invoice lesson count and saves the template', async () => {
  const onSave = vi.fn()
  render(createElement(SettingsPage, { config, onSave }))

  const template = '{student} - {month} - {lessons} שיעורים'
  fireEvent.change(screen.getByLabelText('Default invoice text'), { target: { value: template } })
  expect(screen.getByText(/^דנה לוי - .+ - 4 שיעורים$/)).toBeTruthy()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save settings' })) })
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ default_invoice_description: template }), expect.anything())
})

describe('SettingsPage payment link photo', () => {
  // Value: protects=Remove photo can't be undone by an upload still in flight; fails_when=Remove stays enabled while uploading; why_new=found in PR review; seam=previewImageClient
  it('disables Remove photo until the upload finishes', async () => {
    const pending = deferred()
    upload.fn.mockReturnValue(pending.promise)
    render(createElement(SettingsPage, { config, settings: { preview_image: OLD }, onSave: vi.fn(), getAccessToken: vi.fn() }))

    const file = new File(['x'], 'photo.png', { type: 'image/png' })
    await act(async () => { fireEvent.change(screen.getByLabelText('Payment link photo'), { target: { files: [file] } }) })
    expect(screen.getByText('Remove photo').disabled).toBe(true)

    await act(async () => { pending.resolve(NEW) })
    expect(screen.getByText('Remove photo').disabled).toBe(false)
    expect(screen.getByAltText('Payment link photo').getAttribute('src')).toBe(NEW)
  })
})

describe('SettingsPage default prices', () => {
  // Value: protects=a price saved on another device survives this device's next save; fails_when=the visible price table is kept whole after a rebased save; why_new=found in PR review; seam=onSave
  it('adopts another device’s price while keeping a price edited during the save', async () => {
    const tiers = { regular: { '60': 100, '45': 80, '30': 70 }, non_regular: { '60': 120, '45': 100, '30': 90 } }
    const pending = deferred()
    const onSave = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({})
    render(createElement(SettingsPage, { config, settings: { default_prices: tiers }, onSave, getAccessToken: vi.fn() }))
    const [, fortyFive, sixty] = screen.getAllByRole('spinbutton')

    fireEvent.change(sixty, { target: { value: '110' } })
    await act(async () => { fireEvent.click(screen.getByText('Save settings')) })
    fireEvent.change(sixty, { target: { value: '120' } })
    // The save was rebased onto another device's 45-minute price.
    await act(async () => { pending.resolve({ doc: { default_prices: { ...tiers, regular: { '60': 110, '45': 90, '30': 70 } } }, version: 2 }) })

    expect(sixty.value).toBe('120')
    expect(fortyFive.value).toBe('90')
    await act(async () => { fireEvent.click(screen.getByText('Save settings')) })
    expect(onSave.mock.calls[1][0].default_prices.regular).toEqual({ '60': 120, '45': 90, '30': 70 })
  })
})
