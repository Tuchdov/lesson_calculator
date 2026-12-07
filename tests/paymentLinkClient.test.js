import { assertEquals, assertRejects } from '@std/assert'
import { requestAlternativeLink } from '../src/lib/paymentLinkClient.js'

const respondWith = async (link, run) => {
  const original = globalThis.fetch
  globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ link })))
  try { return await run() } finally { globalThis.fetch = original }
}
const request = () => requestAlternativeLink(() => Promise.resolve('token'), { alternativeLink: 'https://pay.grow.link/a' }, 't@example.com')

// Value: protects=a wrapped link from a deployment or a local sandbox origin can be saved, but nothing else; fails_when=the check only allows https (breaking the supported sandbox on http://localhost) or accepts any http host; why_new=CodeRabbit on PR 24; seam=fetch
Deno.test('requestAlternativeLink accepts https links and http only on localhost', async () => {
  for (const link of ['https://calc.example.com/api/pay?g=a', 'http://localhost:5173/api/pay?g=a', 'http://127.0.0.1:5173/api/pay?g=a']) {
    assertEquals(await respondWith(link, request), link)
  }
  for (const link of ['http://calc.example.com/api/pay?g=a', 'javascript:alert(1)', 'not a url', undefined]) {
    await respondWith(link, () => assertRejects(request, Error, 'Invalid link response'))
  }
})
