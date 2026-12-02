import { createServiceClient } from '@/lib/supabase/server'

// Currencies Paddle reports without minor units (amounts are already whole units)
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'HUF', 'TWD'])

// Paddle sends totals as strings in the currency's lowest unit, e.g. "320" = $3.20
export function paddleAmountToDecimal(total: string | number | undefined, currency: string): number | null {
  const value = typeof total === 'number' ? total : parseFloat(total ?? '')
  if (isNaN(value)) return null
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? value : value / 100
}

export interface UnlockInput {
  sessionId: string
  transactionId: string
  amount: number | null
  currency: string
  customerEmail?: string | null
}

export type UnlockResult =
  | { ok: true; alreadyProcessed: boolean }
  | { ok: false; reason: 'session_not_found' | 'session_not_ready' | 'db_error' }

// Marks a test session as paid. Safe to call more than once for the same
// transaction (webhook and client confirmation can race each other).
export async function unlockSession(input: UnlockInput): Promise<UnlockResult> {
  const { sessionId, transactionId, amount, currency } = input
  const supabase = await createServiceClient()

  const { data: session, error: sessionError } = await supabase
    .from('test_sessions')
    .select('id, status, email')
    .eq('id', sessionId)
    .maybeSingle()

  if (sessionError) {
    console.error('unlockSession: session fetch failed', sessionId, sessionError)
    return { ok: false, reason: 'db_error' }
  }
  if (!session) return { ok: false, reason: 'session_not_found' }
  if (session.status === 'in_progress') return { ok: false, reason: 'session_not_ready' }

  const customerEmail = input.customerEmail || session.email || null

  const { error: paymentError } = await supabase.from('payments').insert({
    session_id: sessionId,
    paddle_transaction_id: transactionId,
    amount,
    currency,
    status: 'completed',
    customer_email: customerEmail,
    paid_at: new Date().toISOString(),
  })

  // 23505 = unique violation: this transaction was already recorded
  const alreadyRecorded = paymentError?.code === '23505'
  if (paymentError && !alreadyRecorded) {
    console.error('unlockSession: payment insert failed', sessionId, paymentError)
    return { ok: false, reason: 'db_error' }
  }

  if (session.status !== 'paid') {
    const { error: updateError } = await supabase
      .from('test_sessions')
      .update({ status: 'paid', ...(customerEmail ? { email: customerEmail } : {}) })
      .eq('id', sessionId)

    if (updateError) {
      console.error('unlockSession: session update failed', sessionId, updateError)
      return { ok: false, reason: 'db_error' }
    }
  }

  const certificateNumber = `MIQ-${new Date().getFullYear()}-${sessionId.slice(0, 8).toUpperCase()}`
  const { error: certError } = await supabase.from('certificates').insert({
    session_id: sessionId,
    certificate_number: certificateNumber,
    generated_at: new Date().toISOString(),
  })
  if (certError && certError.code !== '23505') {
    console.error('unlockSession: certificate insert failed', sessionId, certError)
  }

  return { ok: true, alreadyProcessed: alreadyRecorded || session.status === 'paid' }
}
