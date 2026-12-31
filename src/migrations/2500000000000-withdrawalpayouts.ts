import type { MigrationInterface, QueryRunner } from 'typeorm';

import { FIREPAY_WITHDRAWAL_SCHEMA_SQL } from '../firepay/firepay.schema';
import { PAYOUT_TYPE_SCHEMA_SQL } from '../payouts/payout-types';

/**
 * WITHDRAWAL PAYOUTS — the player picks wallet + type, the admin picks the payer.
 *
 * Two halves, both idempotent and both also ensured at boot (FirepayService
 * and PayoutsService call the same SQL), because migrations here are run by
 * hand and a forgotten one must not break the admin withdrawal list:
 *
 *   1. `withdrawals.payout_type` + `withdrawal_payout_types`
 *      What the player chose (Cash Out / Send Money) and the admin's on/off
 *      switch per wallet and type. Cash Out defaults ON — that is how every
 *      withdrawal already worked — and Send Money defaults OFF.
 *
 *   2. `withdrawals.provider*` + `requested_provider` + `firepay_withdrawal_settings`
 *      Which gateway paid it, that gateway's own status/reference, and the
 *      per-wallet FirePay payout switch. A wallet with no row is OFF, so no
 *      real money leaves until an admin turns one on.
 *
 * ── PROCESSING ──────────────────────────────────────────────────────────
 *
 * This introduces a third live status between PENDING and APPROVED. A payout
 * is PROCESSING from the moment it is handed to a provider until that
 * provider's AUTHENTICATED answer arrives; the player's money stays locked
 * throughout. Anything that treats PENDING as "the only open state" has to be
 * widened to include it — the one-pending-withdrawal-at-a-time guard in
 * `requestWithdrawal` already is.
 */
export class WithdrawalPayouts2500000000000 implements MigrationInterface {
  name = 'WithdrawalPayouts2500000000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const sql of PAYOUT_TYPE_SCHEMA_SQL) await q.query(sql);
    for (const sql of FIREPAY_WITHDRAWAL_SCHEMA_SQL) await q.query(sql);

    // If a CHECK constraint pins withdrawals.status to the old three values, a
    // payout could never be marked PROCESSING and every send would fail at the
    // UPDATE. Widened only when such a constraint actually exists, and rebuilt
    // from its own definition so no other column's rule is lost.
    await q.query(`
      DO $$
      DECLARE
        con RECORD;
        def TEXT;
      BEGIN
        FOR con IN
          SELECT c.conname, pg_get_constraintdef(c.oid) AS cdef
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE n.nspname = 'public'
             AND t.relname = 'withdrawals'
             AND c.contype = 'c'
             AND pg_get_constraintdef(c.oid) ILIKE '%status%'
             AND pg_get_constraintdef(c.oid) ILIKE '%PENDING%'
             AND pg_get_constraintdef(c.oid) NOT ILIKE '%PROCESSING%'
        LOOP
          -- Add PROCESSING to the IN-list rather than rewriting the predicate:
          -- the constraint may also mention other statuses this migration
          -- knows nothing about, and dropping those would reject live rows.
          def := replace(con.cdef, '''PENDING''', '''PENDING'', ''PROCESSING''');
          EXECUTE format('ALTER TABLE public.withdrawals DROP CONSTRAINT %I', con.conname);
          EXECUTE format('ALTER TABLE public.withdrawals ADD CONSTRAINT %I %s', con.conname, def);
        END LOOP;
      END $$;
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS public.firepay_withdrawal_settings;`);
    await q.query(`DROP TABLE IF EXISTS public.withdrawal_payout_types;`);
    await q.query(`DROP INDEX IF EXISTS public.idx_withdrawals_provider_status;`);
    for (const c of [
      'provider_sent_at',
      'provider_error',
      'provider_trx_id',
      'provider_status',
      'provider_ref',
      'requested_provider',
      'provider',
      'payout_type',
    ]) {
      await q.query(`ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS ${c};`);
    }
    // The status constraint is deliberately left widened: narrowing it again
    // would fail on any row still sitting in PROCESSING.
  }
}
