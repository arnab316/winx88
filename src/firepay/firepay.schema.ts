/**
 * Tables and columns the FirePay PAYOUT feature needs. Idempotent.
 *
 * Applied twice on purpose: by migration 2500000000000 and again at boot by
 * FirepayService, so a migration that was never run by hand cannot break the
 * admin withdrawal list (which now reads these columns).
 */
export const FIREPAY_WITHDRAWAL_SCHEMA_SQL: string[] = [
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS provider VARCHAR(20)`,
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS provider_ref VARCHAR(60)`,
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS provider_status VARCHAR(30)`,
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS provider_trx_id VARCHAR(80)`,
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS provider_error TEXT`,
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS provider_sent_at TIMESTAMPTZ`,
  // The payout gateway the PLAYER picked (FirePay or, when NULL, the manual flow).
  `ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS requested_provider VARCHAR(20)`,
  `CREATE INDEX IF NOT EXISTS idx_withdrawals_provider_status
     ON public.withdrawals (provider, status) WHERE provider IS NOT NULL`,
  // A wallet with no row counts as OFF: payouts move real money, so nothing
  // is sent to FirePay until an admin switches a wallet on.
  `CREATE TABLE IF NOT EXISTS public.firepay_withdrawal_settings (
     wallet      VARCHAR(20) PRIMARY KEY,
     enabled     BOOLEAN     NOT NULL DEFAULT FALSE,
     updated_by  INTEGER,
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
];
