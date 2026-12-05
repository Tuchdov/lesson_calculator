import { createPaymentLink, ServiceError } from '../src/api/paymentLinkService.js'

/**
 * Links point back at whichever deployment minted them.
 * @param {object} req The Vercel request.
 * @returns {string | undefined} The https origin.
 */
function requestOrigin(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host
  return host ? `https://${host}` : undefined
}

/**
 * POST /api/create-payment-link: mints a payment link for the signed-in teacher
 * (paymentLinkService.js).
 * @param {object} req The Vercel request.
 * @param {object} res The Vercel response.
 * @returns {Promise<void>}
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' })
    return
  }

  const authHeader = req.headers.authorization || ''
  const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  const { studentName, phone, amount, month, numberOfLessons, paymentProfile, invoiceDescription, lessonStudent, previewImage, alternativeLink } = req.body ?? {}

  try {
    const result = await createPaymentLink({
      accessToken,
      studentName,
      phone,
      amount,
      month,
      numberOfLessons,
      paymentProfile,
      invoiceDescription,
      lessonStudent,
      previewImage,
      alternativeLink,
      allowedEmail: process.env.ALLOWED_EMAIL,
      clientId: process.env.VITE_GOOGLE_CLIENT_ID,
      webhookUrl: process.env.MAKE_WEBHOOK_URL,
      apiKey: process.env.MAKE_API_KEY,
      linkSecret: process.env.PAY_LINK_SECRET,
      baseUrl: requestOrigin(req),
    })
    res.status(200).json(result)
  } catch (err) {
    if (err instanceof ServiceError) {
      res.status(err.status).json({ error: err.message, retryable: !!err.retryable })
      return
    }
    res.status(500).json({ error: 'Unexpected server error.' })
  }
}
