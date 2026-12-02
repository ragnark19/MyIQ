'use server'

import { createServiceClient } from '@/lib/supabase/server'
import { devBypassSchema, confirmPaymentSchema, uuidSchema } from '@/lib/validations'
import { unlockSession, paddleAmountToDecimal } from '@/lib/payments/unlock'

const PADDLE_API_BASE =
  process.env.NODE_ENV === 'production' ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com'

// Lightweight status check used while waiting for the payment to be confirmed
export async function getSessionStatus(input: unknown) {
  const parsed = uuidSchema.safeParse(input)
  if (!parsed.success) return { status: null }

  const supabase = await createServiceClient()
  const { data } = await supabase
    .from('test_sessions')
    .select('status')
    .eq('id', parsed.data)
    .maybeSingle()

  return { status: (data?.status as string | undefined) ?? null }
}

// Called by the browser right after Paddle checkout completes. Verifies the
// transaction directly with Paddle's API and unlocks the session, so the
// customer gets their results even if the webhook is late or fails.
export async function confirmPayment(input: unknown) {
  const parsed = confirmPaymentSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: 'Invalid input' }

  const { sessionId, transactionId } = parsed.data
  const apiKey = process.env.PADDLE_API_KEY
  if (!apiKey) {
    console.error('confirmPayment: PADDLE_API_KEY is not set')
    return { success: false, error: 'not_configured' }
  }

  try {
    const res = await fetch(
      `${PADDLE_API_BASE}/transactions/${encodeURIComponent(transactionId)}?include=customer`,
      { headers: { Authorization: `Bearer ${apiKey}` }, cache: 'no-store' }
    )
    if (!res.ok) {
      console.error('confirmPayment: Paddle API error', res.status, transactionId)
      return { success: false, error: 'paddle_api_error' }
    }

    const { data: txn } = await res.json()

    // Only trust a transaction that Paddle says is paid and that belongs to this session
    if (txn?.custom_data?.sessionId !== sessionId) {
      console.error('confirmPayment: session mismatch', transactionId, sessionId)
      return { success: false, error: 'mismatch' }
    }
    if (txn.status !== 'paid' && txn.status !== 'completed') {
      return { success: false, error: 'not_paid_yet' }
    }

    const currency = txn.details?.totals?.currency_code || txn.currency_code || 'USD'
    const result = await unlockSession({
      sessionId,
      transactionId,
      amount: paddleAmountToDecimal(txn.details?.totals?.total, currency),
      currency,
      customerEmail: txn.customer?.email ?? null,
    })

    if (!result.ok) {
      console.error('confirmPayment: unlock failed', sessionId, result.reason)
      return { success: false, error: result.reason }
    }
    return { success: true }
  } catch (error) {
    console.error('confirmPayment error:', error)
    return { success: false, error: 'internal' }
  }
}

export async function devBypassPayment(input: unknown) {
  // Hard block in production
  if (process.env.NODE_ENV === 'production') {
    return { error: 'Not available' }
  }

  const parsed = devBypassSchema.safeParse(input)
  if (!parsed.success) {
    return { error: 'Invalid input' }
  }

  const { sessionId, email } = parsed.data

  try {
    const supabase = await createServiceClient()

    // Verify session exists and is completed
    const { data: session, error: sessionError } = await supabase
      .from('test_sessions')
      .select('id, status')
      .eq('id', sessionId)
      .single()

    if (sessionError || !session) {
      return { error: 'Session not found' }
    }

    if (session.status !== 'completed') {
      return { error: 'Session not in completed state' }
    }

    const customerEmail = email || 'dev@localhost'

    // Create dev payment record
    const { error: paymentError } = await supabase
      .from('payments')
      .insert({
        session_id: sessionId,
        paddle_transaction_id: `dev_${Date.now()}`,
        amount: 0,
        currency: 'USD',
        status: 'completed',
        customer_email: customerEmail,
        paid_at: new Date().toISOString(),
      })

    if (paymentError) {
      console.error('Dev bypass payment error:', paymentError)
    }

    // Update session to paid
    await supabase
      .from('test_sessions')
      .update({ status: 'paid', email: customerEmail })
      .eq('id', sessionId)

    // Create certificate
    const certificateNumber = `MIQ-${new Date().getFullYear()}-${sessionId.slice(0, 8).toUpperCase()}`
    await supabase
      .from('certificates')
      .insert({
        session_id: sessionId,
        certificate_number: certificateNumber,
        generated_at: new Date().toISOString(),
      })

    return { success: true }
  } catch (error) {
    console.error('Dev bypass error:', error)
    return { error: 'Internal server error' }
  }
}
