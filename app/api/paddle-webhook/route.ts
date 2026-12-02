import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import crypto from 'crypto'
import { unlockSession, paddleAmountToDecimal } from '@/lib/payments/unlock'

const MAX_SIGNATURE_AGE_SECONDS = 300

// Verify Paddle v2 webhook signature
// Header format: ts=TIMESTAMP;h1=HASH
// Signed payload: TIMESTAMP:RAW_BODY
function verifyPaddleSignature(
  rawBody: string,
  signatureHeader: string,
  secret: string
): boolean {
  if (!secret || !signatureHeader) return false

  // Parse ts= and h1= from the header
  const parts: Record<string, string> = {}
  for (const part of signatureHeader.split(';')) {
    const [key, ...valueParts] = part.split('=')
    if (key && valueParts.length > 0) {
      parts[key] = valueParts.join('=')
    }
  }

  const ts = parts['ts']
  const h1 = parts['h1']
  if (!ts || !h1) return false

  // Reject if timestamp is too old (prevent replay attacks)
  const timestampSeconds = parseInt(ts, 10)
  if (isNaN(timestampSeconds)) return false
  const now = Math.floor(Date.now() / 1000)
  if (Math.abs(now - timestampSeconds) > MAX_SIGNATURE_AGE_SECONDS) return false

  // Build signed payload: ts:rawBody
  const signedPayload = `${ts}:${rawBody}`
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('hex')

  // Timing-safe comparison
  if (expectedSignature.length !== h1.length) return false
  return crypto.timingSafeEqual(
    Buffer.from(expectedSignature),
    Buffer.from(h1)
  )
}

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text()
    const signatureHeader = request.headers.get('paddle-signature') || ''
    const secret = process.env.PADDLE_WEBHOOK_SECRET || ''

    // Always verify signature — no exceptions
    if (!verifyPaddleSignature(rawBody, signatureHeader, secret)) {
      console.error('Webhook signature verification failed')
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
    }

    const event = JSON.parse(rawBody)
    const eventType = event.event_type

    // Handle transaction completed event
    if (eventType === 'transaction.completed') {
      const transactionId = event.data.id
      const customData = event.data.custom_data || {}
      const sessionId = customData.sessionId
      const currency = event.data.details?.totals?.currency_code || event.data.currency_code || 'USD'
      const amount = paddleAmountToDecimal(event.data.details?.totals?.total, currency)

      if (!sessionId) {
        // Not one of our test sessions (e.g. a simulated event). Acknowledge so Paddle doesn't retry.
        console.warn('Webhook transaction without sessionId:', transactionId)
        return NextResponse.json({ success: true, message: 'No sessionId, ignored' })
      }

      // Paddle v2 webhooks carry customer_id, not the email; unlockSession
      // falls back to the email the customer entered before checkout.
      const result = await unlockSession({ sessionId, transactionId, amount, currency })

      if (!result.ok) {
        console.error('Webhook unlock failed:', sessionId, transactionId, result.reason)
        // 500 makes Paddle retry later; a missing session will never succeed, so don't retry that
        const status = result.reason === 'session_not_found' ? 400 : 500
        return NextResponse.json({ error: result.reason }, { status })
      }

      return NextResponse.json({ success: true, alreadyProcessed: result.alreadyProcessed })
    }

    // Handle payment failed
    if (eventType === 'transaction.payment_failed') {
      const customData = event.data.custom_data || {}
      const sessionId = customData.sessionId

      if (sessionId) {
        const supabase = await createServiceClient()

        await supabase
          .from('payments')
          .insert({
            session_id: sessionId,
            paddle_transaction_id: event.data.id,
            status: 'failed',
            customer_email: event.data.customer?.email
          })
      }

      return NextResponse.json({ success: true })
    }

    // Return success for unhandled events
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Webhook error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
