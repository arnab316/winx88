import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * FIREPAY — automated mobile-wallet DEPOSITS (bKash / Nagad / Rocket / Upay).
 *
 * Sits alongside the manual agent flow AND alongside WinyPay rather than
 * replacing either: a player picks instant payment or the existing
 * send-a-screenshot route, and a FirePay outage leaves deposits still flowing.
 *
 * No new deposit table. `deposits.provider` / `provider_txn_id` / `pay_type` /
 * `pay_url` already exist from the WinyPay work (migration 1920000000000), and
 * reusing them means admin lists, player history, turnover, promotions and the
 * financial ledger all see a FirePay deposit without a single new reader.
 *
 * ── The webhook is NOT trusted ──────────────────────────────────────────
 *
 * FirePay's webhook carries no signature. Nothing in their spec signs it, and
 * there is no shared secret: an unauthenticated POST claiming
 * `deposit.approved` is indistinguishable from a real one. So the webhook is
 * treated purely as a nudge, and the credit decision comes from calling
 * GET /v1/deposits/:id with our API key over TLS.
 *
 * `firepay_webhook_events` records what arrived, before any of that. It is an
 * audit trail and a forensic record, never an authority — a row here does not
 * mean money moved, only that someone posted to the endpoint.
 */
export class FirepayDeposit2490000000000 implements MigrationInterface {
  name = 'FirepayDeposit2490000000000';

  public async up(q: QueryRunner): Promise<void> {
    // The id sequence can lag behind MAX(id) after a dump/restore that
    // inserted rows with explicit ids, which makes a plain INSERT collide on
    // the pkey. Same guard the WinyPay and crypto gateway migrations needed.
    await q.query(`
      SELECT setval(
        pg_get_serial_sequence('public.payment_gateways', 'id'),
        COALESCE((SELECT MAX(id) FROM public.payment_gateways), 1),
        (SELECT EXISTS (SELECT 1 FROM public.payment_gateways))
      );
    `);

    // ONLINE is the automated-PSP lane, already permitted by the type check
    // since WinyPay. FirepayService resolves its own gateway id by this exact
    // name, so renaming the row breaks deposits.
    await q.query(`
      INSERT INTO public.payment_gateways (name, type, account_no, is_active, created_at)
      SELECT 'FirePay', 'ONLINE', NULL, TRUE, NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM public.payment_gateways WHERE name = 'FirePay'
      );
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS public.firepay_webhook_events (
        id                BIGSERIAL    PRIMARY KEY,
        event             VARCHAR(40),
        -- FirePay's deposit id (DP + 8 chars). Not unique: the same deposit
        -- legitimately produces several events, and retries repeat them.
        deposit_id        VARCHAR(32),
        -- Our deposit_code, echoed back as external_order_id.
        external_order_id VARCHAR(64),
        -- What the webhook claimed. Recorded for forensics, never acted on
        -- directly, because none of it is authenticated.
        claimed_status    VARCHAR(32),
        claimed_amount    NUMERIC(18,2),
        -- What GET /v1/deposits/:id actually said when we asked.
        verified_status   VARCHAR(32),
        -- Whether this event resulted in a credit, and why not when it did not.
        outcome           VARCHAR(32)  NOT NULL DEFAULT 'RECEIVED',
        note              TEXT,
        raw               JSONB,
        remote_ip         VARCHAR(64),
        received_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
    `);

    await q.query(`
      CREATE INDEX IF NOT EXISTS idx_firepay_webhook_order
        ON public.firepay_webhook_events (external_order_id, received_at DESC);
    `);

    // The forensics query that matters: what arrived that we refused, and from
    // where. A burst of these is someone probing the endpoint.
    await q.query(`
      CREATE INDEX IF NOT EXISTS idx_firepay_webhook_refused
        ON public.firepay_webhook_events (received_at DESC)
       WHERE outcome <> 'CREDITED';
    `);

    // Per-wallet deposit switch. A wallet with no row counts as ON, so
    // installing this changes nothing until an admin switches one off.
    await q.query(`
      CREATE TABLE IF NOT EXISTS public.firepay_wallet_settings (
        wallet      VARCHAR(20) PRIMARY KEY,
        enabled     BOOLEAN     NOT NULL DEFAULT TRUE,
        updated_by  INTEGER,
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS public.firepay_webhook_events;`);
    await q.query(`DROP TABLE IF EXISTS public.firepay_wallet_settings;`);
    // Only removes the gateway if nothing depends on it. Deposits reference it,
    // and dropping a gateway that has taken money would orphan real financial
    // history.
    await q.query(`
      DELETE FROM public.payment_gateways g
       WHERE g.name = 'FirePay'
         AND NOT EXISTS (SELECT 1 FROM public.agents   a WHERE a.gateway_id = g.id)
         AND NOT EXISTS (SELECT 1 FROM public.deposits d WHERE d.gateway_id = g.id);
    `);
  }
}
