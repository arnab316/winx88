import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

import { WalletService } from '../wallet/wallet.service';
import {
  FIREPAY_WALLETS,
  FirepayClient,
  FirepayDeposit,
  FirepayWithdrawal,
  type FirepayWallet,
} from './firepay.client';
import { FIREPAY_WITHDRAWAL_SCHEMA_SQL } from './firepay.schema';

/**
 * "FirePay could not do this" — answered as 424, NOT 502.
 *
 * A 502 from the API is indistinguishable from the proxy's own "bad gateway"
 * page: the proxy/CDN swaps in an error page that carries no CORS headers, and
 * the browser then hides the real message behind "Failed to fetch". A 4xx
 * passes through untouched, so the player and the admin see what went wrong.
 */
export class FirepayUnavailableException extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.FAILED_DEPENDENCY);
  }
}

/** FirePay deposit statuses that mean the player has paid. */
const PAID = new Set(['approved']);
/** Statuses that mean this deposit will never complete. */
const DEAD = new Set(['rejected', 'expired', 'fraud']);
/** FirePay payout statuses: paid out / will never be paid out. */
const PAYOUT_PAID = new Set(['approved']);
const PAYOUT_DEAD = new Set(['rejected', 'expired']);

/**
 * Bare Bangladesh mobile number (01XXXXXXXXX) from any stored format
 * (+8801…, 8801…, 01…, 1…), or null when it cannot be one.
 */
export function normaliseBdPhone(raw: unknown): string | null {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('880')) d = d.slice(3);
  if (d.length === 10 && d.startsWith('1')) d = `0${d}`;
  return /^01[3-9]\d{8}$/.test(d) ? d : null;
}

/** Which FirePay wallet a withdrawal gateway pays through (by its name). */
export function walletFromGatewayName(name: unknown): FirepayWallet | null {
  const n = String(name ?? '').toLowerCase();
  for (const w of FIREPAY_WALLETS) if (n.includes(w)) return w;
  return null;
}

@Injectable()
export class FirepayService implements OnModuleInit {
  private readonly logger = new Logger(FirepayService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly client: FirepayClient,
    private readonly wallet: WalletService,
  ) {}

  /**
   * Where FIREPAY calls US, server to server.
   *
   * This is the API host, which is NOT where a browser should be sent.
   */
  private baseUrl(): string {
    return (
      this.config.get<string>('FIREPAY_CALLBACK_BASE') ??
      this.config.get<string>('APP_BASE_URL') ??
      ''
    ).replace(/\/+$/, '');
  }

  /**
   * Where FIREPAY sends the PLAYER back to, when the client did not say.
   *
   * A separate setting from the callback base, because the two are different
   * hosts and conflating them is how the fallback ended up pointing a
   * browser at the API host, which serves no pages. `APP_BASE_URL` is no
   * use as a fallback either - on this deployment it holds another brand's
   * domain entirely - so an unset value yields an empty string, and the
   * caller treats that as "no usable default" rather than sending FirePay
   * somewhere wrong.
   */
  private siteUrl(): string {
    return (this.config.get<string>('PLAYER_BASE_URL') ?? '').replace(/\/+$/, '');
  }

  // ── Admin on/off switch per wallet ─────────────────────────────
  // A wallet with no row counts as ON, so nothing changes until an admin
  // switches one off. The table creates itself (IF NOT EXISTS): migrations
  // here are run by hand, and a forgotten one must not break deposits.
  private settingsReady?: Promise<void>;

  private ensureSettingsTable(): Promise<void> {
    this.settingsReady ??= this.dataSource
      .query(
        `CREATE TABLE IF NOT EXISTS public.firepay_wallet_settings (
           wallet      VARCHAR(20) PRIMARY KEY,
           enabled     BOOLEAN     NOT NULL DEFAULT TRUE,
           updated_by  INTEGER,
           updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`,
      )
      .then(() => undefined)
      .catch((err) => {
        this.settingsReady = undefined; // retry next call
        throw err;
      });
    return this.settingsReady;
  }

  /** { bkash: true, nagad: false, … } — missing rows are ON. */
  async walletSettings(): Promise<Record<FirepayWallet, boolean>> {
    await this.ensureSettingsTable();
    const rows: Array<{ wallet: string; enabled: boolean }> =
      await this.dataSource.query(
        `SELECT wallet, enabled FROM public.firepay_wallet_settings`,
      );
    const out = {} as Record<FirepayWallet, boolean>;
    for (const w of FIREPAY_WALLETS) out[w] = true;
    for (const r of rows) {
      if ((FIREPAY_WALLETS as string[]).includes(r.wallet)) {
        out[r.wallet as FirepayWallet] = r.enabled;
      }
    }
    return out;
  }

  /**
   * What the player's deposit page may offer. With no API key every wallet is
   * off, so the page never shows a gateway that can only answer with an error.
   */
  async playerWallets(): Promise<Record<FirepayWallet, boolean>> {
    const wallets = await this.walletSettings();
    if (!this.client.configured) for (const w of FIREPAY_WALLETS) wallets[w] = false;
    return wallets;
  }

  async setWalletEnabled(
    walletRaw: string,
    enabled: boolean,
    adminId: number | null,
  ) {
    const wallet = String(walletRaw || '').toLowerCase() as FirepayWallet;
    if (!FIREPAY_WALLETS.includes(wallet)) {
      throw new BadRequestException(
        `wallet must be one of: ${FIREPAY_WALLETS.join(', ')}`,
      );
    }
    await this.ensureSettingsTable();
    await this.dataSource.query(
      `INSERT INTO public.firepay_wallet_settings (wallet, enabled, updated_by, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (wallet) DO UPDATE
         SET enabled = EXCLUDED.enabled,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
      [wallet, enabled, adminId],
    );
    return this.walletSettings();
  }

  /** One switch for all of Instant Pay: sets every wallet the same. */
  async setAllEnabled(enabled: boolean, adminId: number | null) {
    await this.ensureSettingsTable();
    for (const wallet of FIREPAY_WALLETS) {
      await this.dataSource.query(
        `INSERT INTO public.firepay_wallet_settings (wallet, enabled, updated_by, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (wallet) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()`,
        [wallet, enabled, adminId],
      );
    }
    return this.walletSettings();
  }

  /** Our internal gateway row. deposits.gateway_id is NOT NULL. */
  private async gatewayId(): Promise<number> {
    const rows = await this.dataSource.query(
      `SELECT id FROM payment_gateways
        WHERE name = 'FirePay' AND is_active = TRUE
        ORDER BY id LIMIT 1`,
    );
    if (!rows.length) {
      throw new BadRequestException('FirePay gateway is not configured/active');
    }
    return Number(rows[0].id);
  }

  /**
   * The URL FirePay hands the player back to.
   *
   * `return_url` is REQUIRED by FirePay (their validator answers
   * "order_id and return_url are required"), so this must always produce
   * something. The client's own origin is preferred, since that is the site
   * the player is actually on; PLAYER_BASE_URL is the fallback for a caller
   * that sends none.
   *
   * Only http(s) absolute URLs are accepted. A relative path or a
   * javascript: URL would either break their validator or, worse, be handed
   * back to a browser - and the value arrives in a request body, so it is
   * not trusted just because it came from our own frontend.
   */
  private resolveReturnUrl(requested: string | undefined, orderId: string): string {
    /**
     * Carry our own order id back.
     *
     * FirePay's specification does not say what, if anything, it appends to
     * return_url, so the return page cannot be built on the assumption that
     * an identifier will be there. Adding ours makes the page able to show
     * the player which deposit they are looking at either way, and an extra
     * parameter is harmless if FirePay adds its own.
     */
    const withOrder = (base: string) => {
      try {
        const u = new URL(base);
        if (!u.searchParams.has('order_id')) u.searchParams.set('order_id', orderId);
        return u.toString();
      } catch {
        return base;
      }
    };

    const candidate = (requested ?? '').trim();
    if (/^https?:\/\//i.test(candidate)) return withOrder(candidate);

    const site = this.siteUrl();
    if (site) return withOrder(`${site}/deposit-return`);

    // Last resort. FirePay refuses the deposit without a return_url, so a
    // wrong-host URL still beats no deposit at all - but it is worth saying
    // loudly, because the player's way back is broken until it is set.
    this.logger.warn(
      'PLAYER_BASE_URL is not set and no returnUrl was sent — FirePay will ' +
        'send the player back to the API host, which serves no pages.',
    );
    return `${this.baseUrl()}/deposit-return`;
  }

  /**
   * One of the player's own FirePay deposits, for the return page.
   *
   * Reads OUR deposits table, not FirePay — the return page is UX, and the
   * authoritative status arrives by webhook or by the reconciler's
   * authenticated GET. Scoped to the caller's own user_id so one player can
   * never read another's deposit by guessing an order id.
   */
  async depositStatusForPlayer(userId: number, orderId: string) {
    const code = String(orderId || '').trim();
    if (!code) throw new BadRequestException('orderId is required');

    const [row] = await this.dataSource.query(
      `SELECT deposit_code AS "orderId", amount, status, pay_type AS "wallet",
              provider_txn_id AS "providerTxnId",
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM deposits
        WHERE deposit_code = $1 AND user_id = $2
        LIMIT 1`,
      [code, userId],
    );
    if (!row) throw new NotFoundException('Deposit not found');

    return {
      orderId: row.orderId,
      amount: Number(row.amount),
      status: String(row.status ?? '').toUpperCase(),
      wallet: row.wallet ?? null,
      // FirePay's own deposit id. It is what their return URL calls
      // `deposit_id`, and what support will ask the player to quote.
      providerTxnId: row.providerTxnId ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  // ── player starts a deposit ──────────────────────────────────────────

  /**
   * Create a pending deposit and hand back FirePay's hosted payment page.
   *
   * The pending row is written BEFORE FirePay is called, so a deposit that
   * is created at their end but whose response we never see still has a
   * record here for reconciliation. The reverse order would lose it.
   */
  async initiateDeposit(args: {
    userId: number;
    amount: number;
    wallet: string;
    promotionId?: number;
    returnUrl?: string;
  }) {
    const wallet = String(args.wallet || '').toLowerCase() as FirepayWallet;
    if (!FIREPAY_WALLETS.includes(wallet)) {
      throw new BadRequestException(
        `wallet must be one of: ${FIREPAY_WALLETS.join(', ')}`,
      );
    }
    if (!this.client.configured) {
      throw new FirepayUnavailableException('FirePay is not configured.');
    }
    // Admin switch. Checked here, not only hidden on the site, so an old
    // page or a hand-made request cannot start a deposit on a wallet that
    // has been switched off.
    if (!(await this.walletSettings())[wallet]) {
      throw new BadRequestException(
        'Instant Pay is not available for this wallet right now. Please choose another method.',
      );
    }

    const gatewayId = await this.gatewayId();

    // Runs the standard deposit gate (limits, duplicate guard, promotion
    // eligibility) and reuses the deposits table, so admin lists, player
    // history and turnover see this exactly like any other deposit.
    const { depositId, depositCode } = await this.wallet.createProviderDeposit({
      userId: args.userId,
      gatewayId,
      amount: args.amount,
      payType: wallet,
      provider: 'FIREPAY',
      promotionId: args.promotionId,
    });

    const res = await this.client.createDeposit({
      amount: args.amount,
      wallet: this.client.walletCode(wallet),
      order_id: depositCode,
      // The player's browser goes here after FirePay approves, rejects or
      // expires the deposit - never to the callback host.
      return_url: this.resolveReturnUrl(args.returnUrl, depositCode),
      callback_url: `${this.baseUrl()}/firepay/deposit/callback`,
    });

    if (!res.ok) {
      // A timeout or transport error may have created the deposit anyway, so
      // it is NOT rejected here — rejecting a deposit the player then pays
      // would strand their money. It stays PENDING for the reconciler, and
      // the player is told to try again rather than being charged twice.
      const indeterminate = res.code === 'TIMEOUT' || res.code === 'TRANSPORT';
      if (!indeterminate) {
        await this.wallet
          .rejectDepositFromProvider(depositId, res.message || 'FirePay refused')
          .catch((e) =>
            this.logger.warn(`reject after create-failure failed: ${e?.message}`),
          );
      } else {
        this.logger.error(
          '[firepay] RECONCILE create',
          `order=${depositCode} code=${res.code} ${res.message} — deposit left ` +
            'PENDING because FirePay may have created it.',
        );
      }
      throw new FirepayUnavailableException(
        res.message || 'Could not start the payment. Please try again.',
      );
    }

    const data = res.data;
    if (!data?.payment_url) {
      await this.wallet
        .rejectDepositFromProvider(depositId, 'FirePay returned no payment page')
        .catch(() => undefined);
      throw new FirepayUnavailableException('FirePay returned no payment page.');
    }

    await this.dataSource.query(
      `UPDATE deposits
          SET pay_url = $1, provider_txn_id = $2, updated_at = NOW()
        WHERE id = $3`,
      [data.payment_url, data.deposit_id ?? null, depositId],
    );

    return {
      depositId,
      orderId: depositCode,
      payUrl: data.payment_url,
      agentNumber: data.agent_number ?? null,
      expiresAt: data.expires_at ?? null,
      wallet,
    };
  }

  // ── the webhook ──────────────────────────────────────────────────────

  /**
   * Handle a FirePay webhook.
   *
   * ── Read this before changing anything here ────────────────────────
   *
   * FirePay does not sign its webhooks. There is no HMAC, no secret, no
   * signature header anywhere in their specification. A POST to this
   * endpoint claiming `deposit.approved` is therefore indistinguishable
   * from a forgery, and crediting from its contents would let anyone who
   * learns the URL mint balance.
   *
   * So the body is never believed. It is used for exactly one thing:
   * working out WHICH deposit to go and ask about. The answer then comes
   * from GET /v1/deposits/:id, authenticated with our API key over TLS,
   * and that is what decides whether money moves.
   *
   * The consequence is that a forged webhook costs one outbound API call
   * and nothing else, and a genuine webhook we somehow miss is still picked
   * up by the reconciler. Always returns 200 so FirePay stops retrying.
   */
  async handleWebhook(body: any, remoteIp?: string) {
    const event = String(body?.event ?? '');
    const data = body?.data ?? {};
    const depositRef = String(data?.deposit_id ?? '');
    const orderId = String(data?.external_order_id ?? '');

    const eventRowId = await this.recordEvent({
      event,
      depositRef,
      orderId,
      claimedStatus: data?.status ?? event.split('.')[1] ?? null,
      claimedAmount: Number(data?.amount ?? 0) || null,
      raw: body,
      remoteIp,
    });

    // Payout events: same rule as deposits — the body only says which payout
    // to re-check; the answer comes from an authenticated GET.
    if (event.startsWith('withdrawal.')) {
      return this.handleWithdrawalEvent(event, data, eventRowId);
    }

    if (!orderId && !depositRef) {
      await this.closeEvent(eventRowId, 'NO_REFERENCE');
      return { received: true };
    }

    const [dep] = await this.dataSource.query(
      `SELECT id, status, amount, provider_txn_id
         FROM deposits
        WHERE provider = 'FIREPAY' AND deposit_code = $1
        LIMIT 1`,
      [orderId],
    );

    if (!dep) {
      // Either a forgery, or an order from a different environment pointed
      // at this webhook URL. Acked so FirePay stops retrying; nothing moves.
      await this.closeEvent(eventRowId, 'UNKNOWN_ORDER');
      this.logger.warn(
        '[firepay] webhook for unknown order',
        `order=${orderId} deposit=${depositRef} ip=${remoteIp ?? '?'}`,
      );
      return { received: true };
    }

    if (dep.status !== 'PENDING') {
      await this.closeEvent(eventRowId, 'ALREADY_FINAL');
      return { received: true };
    }

    // The id FirePay gave us at creation wins. The webhook's own deposit_id is
    // only a fallback for a create whose response we never saw, and
    // settleFromProvider then insists that it belongs to this order.
    await this.settleFromProvider(
      Number(dep.id),
      orderId,
      String(dep.provider_txn_id || depositRef || ''),
      Number(dep.amount),
      eventRowId,
    );

    return { received: true };
  }

  /**
   * Ask FirePay what actually happened, then act on the answer.
   *
   * Shared by the webhook and the reconciler, so a deposit settles the same
   * way whichever noticed it first.
   */
  private async settleFromProvider(
    depositId: number,
    depositCode: string,
    providerDepositId: string,
    ourAmount: number,
    eventRowId?: number,
  ): Promise<void> {
    if (!providerDepositId) {
      await this.closeEvent(eventRowId, 'NO_PROVIDER_ID');
      return;
    }

    const res = await this.client.getDeposit(providerDepositId);
    if (!res.ok) {
      // Could not verify, so nothing is decided. The deposit stays PENDING
      // and the reconciler tries again — far better than guessing from an
      // unauthenticated webhook.
      await this.closeEvent(eventRowId, 'VERIFY_FAILED', res.message);
      this.logger.warn(
        '[firepay] could not verify deposit',
        `deposit=${providerDepositId} ${res.code} ${res.message}`,
      );
      return;
    }

    const live = res.data as FirepayDeposit;
    const status = String(live.status ?? '').toLowerCase();

    // The answer must be about THIS order. An authenticated "approved" proves
    // that SOME deposit was paid; without this check, a forged webhook naming
    // the caller's own pending order and another, already-paid deposit id of
    // the same amount would be credited. That matters twice over here: the
    // merchant account is shared with another brand, so its paid deposits
    // answer to our API key too.
    const liveOrder = String(live.external_order_id ?? '').trim();
    if (liveOrder !== depositCode) {
      await this.closeEvent(
        eventRowId,
        'IDENTITY_MISMATCH',
        `FirePay answered for ${liveOrder || '?'}`,
        status,
      );
      this.logger.error(
        '[firepay] IDENTITY MISMATCH — not settled',
        `order=${depositCode} provider=${providerDepositId} ` +
          `answered for ${liveOrder || '?'}. Needs a human.`,
      );
      return;
    }

    if (PAID.has(status)) {
      // The amount is checked against our own pending row before crediting.
      // If they disagree, something is wrong that no amount of retrying
      // fixes, and crediting the larger of two numbers is how a gateway
      // integration loses money.
      const paid = Number(live.amount ?? 0);
      if (Math.abs(paid - ourAmount) > 0.009) {
        await this.closeEvent(
          eventRowId,
          'AMOUNT_MISMATCH',
          `we recorded ${ourAmount}, FirePay reports ${paid}`,
          status,
        );
        this.logger.error(
          '[firepay] AMOUNT MISMATCH — not credited',
          `depositId=${depositId} ours=${ourAmount} theirs=${paid} ` +
            `provider=${providerDepositId}. Needs a human.`,
        );
        return;
      }

      try {
        await this.wallet.approveDepositFromProvider(
          depositId,
          live.customer_trx_id || live.deposit_id,
        );
        await this.closeEvent(eventRowId, 'CREDITED', null, status);
        this.logger.log(
          `[firepay] deposit ${depositId} approved and credited (${paid})`,
        );
      } catch (e: any) {
        // Lost a race with a duplicate webhook: already final is success.
        const [now] = await this.dataSource.query(
          `SELECT status FROM deposits WHERE id = $1`,
          [depositId],
        );
        if (now && now.status !== 'PENDING') {
          await this.closeEvent(eventRowId, 'ALREADY_FINAL', null, status);
          return;
        }
        await this.closeEvent(eventRowId, 'CREDIT_FAILED', e?.message, status);
        throw e;
      }
      return;
    }

    if (DEAD.has(status)) {
      await this.wallet
        .rejectDepositFromProvider(
          depositId,
          `FirePay reported ${status}`,
          live.deposit_id,
        )
        .catch((e) => this.logger.warn(`reject failed: ${e?.message}`));
      await this.closeEvent(eventRowId, 'REJECTED', null, status);
      return;
    }

    // pending / awaiting_trx / awaiting_sms / review — still in flight, and
    // `review` in particular must NOT be credited. Left for the reconciler.
    await this.closeEvent(eventRowId, 'STILL_OPEN', null, status);
  }

  // ── reconciliation ───────────────────────────────────────────────────

  /**
   * Settle FirePay deposits that are still pending on our side.
   *
   * The safety net for every way a webhook can fail to arrive: their three
   * retries all timing out, our server restarting mid-request, a deposit
   * created during a network blip whose response we never saw. Without it,
   * a player who genuinely paid waits for a human to notice.
   */
  async reconcilePending(opts: { olderThanMinutes?: number; limit?: number } = {}) {
    const age = opts.olderThanMinutes ?? 2;
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);

    const rows = await this.dataSource.query(
      `SELECT id, amount, provider_txn_id, deposit_code
         FROM deposits
        WHERE provider = 'FIREPAY'
          AND status = 'PENDING'
          AND created_at < NOW() - ($1 || ' minutes')::interval
        ORDER BY created_at ASC
        LIMIT $2`,
      [String(age), limit],
    );

    let settled = 0;
    for (const row of rows) {
      const before = row.status;
      await this.settleFromProvider(
        Number(row.id),
        String(row.deposit_code),
        String(row.provider_txn_id ?? ''),
        Number(row.amount),
      ).catch((e) =>
        this.logger.warn(`[firepay] reconcile ${row.deposit_code}: ${e?.message}`),
      );
      const [now] = await this.dataSource.query(
        `SELECT status FROM deposits WHERE id = $1`,
        [row.id],
      );
      if (now && now.status !== before && now.status !== 'PENDING') settled++;
    }

    return { checked: rows.length, settled };
  }

  // ═════════════════════════════════════════════════════════════════
  // PAYOUTS (withdrawals) — an admin sends a PENDING withdrawal to FirePay
  // ═════════════════════════════════════════════════════════════════
  //
  // Money model: the player's amount is already in wallets.locked_balance from
  // the moment they asked. Sending to FirePay only moves the row to PROCESSING;
  // the lock is released (paid) or refunded only when FirePay's AUTHENTICATED
  // answer says approved / rejected / expired. A webhook body is never trusted.

  private withdrawalSchemaReady?: Promise<void>;

  /** Adds the payout columns/table if the migration has not been run. */
  ensureWithdrawalSchema(): Promise<void> {
    this.withdrawalSchemaReady ??= (async () => {
      for (const sql of FIREPAY_WITHDRAWAL_SCHEMA_SQL) {
        await this.dataSource.query(sql);
      }
    })().catch((err) => {
      this.withdrawalSchemaReady = undefined; // retry next call
      throw err;
    });
    return this.withdrawalSchemaReady;
  }

  async onModuleInit() {
    await this.ensureWithdrawalSchema().catch((e) =>
      this.logger.error(
        `[firepay] could not ensure payout tables: ${e?.message} — run npm run migration:run`,
      ),
    );
  }

  /** { bkash: false, … } — a wallet with no row is OFF. */
  async withdrawalSettings(): Promise<Record<FirepayWallet, boolean>> {
    await this.ensureWithdrawalSchema();
    const rows: Array<{ wallet: string; enabled: boolean }> =
      await this.dataSource.query(
        `SELECT wallet, enabled FROM public.firepay_withdrawal_settings`,
      );
    const out = {} as Record<FirepayWallet, boolean>;
    for (const w of FIREPAY_WALLETS) out[w] = false;
    for (const r of rows) {
      if ((FIREPAY_WALLETS as string[]).includes(r.wallet)) {
        out[r.wallet as FirepayWallet] = r.enabled;
      }
    }
    return out;
  }

  async setWithdrawalEnabled(
    walletRaw: string,
    enabled: boolean,
    adminId: number | null,
  ) {
    const wallet = String(walletRaw || '').toLowerCase() as FirepayWallet;
    if (!FIREPAY_WALLETS.includes(wallet)) {
      throw new BadRequestException(
        `wallet must be one of: ${FIREPAY_WALLETS.join(', ')}`,
      );
    }
    await this.ensureWithdrawalSchema();
    await this.upsertWithdrawalSwitch(wallet, enabled, adminId);
    return this.withdrawalSettings();
  }

  async setAllWithdrawalsEnabled(enabled: boolean, adminId: number | null) {
    await this.ensureWithdrawalSchema();
    for (const wallet of FIREPAY_WALLETS) {
      await this.upsertWithdrawalSwitch(wallet, enabled, adminId);
    }
    return this.withdrawalSettings();
  }

  /**
   * Can FirePay pay a withdrawal on this gateway right now? For the admin's
   * "Pay with" list. sendWithdrawal checks all of it again when it runs.
   */
  async payoutAvailability(gatewayName: string | null): Promise<{ ok: boolean; reason?: string }> {
    if (!this.client.configured) return { ok: false, reason: 'FirePay is not configured' };
    const wallet = walletFromGatewayName(gatewayName);
    if (!wallet) return { ok: false, reason: `FirePay cannot pay to ${gatewayName ?? 'this method'}` };
    if (!(await this.withdrawalSettings())[wallet]) {
      return { ok: false, reason: `FirePay payouts are off for ${wallet}` };
    }
    return { ok: true };
  }

  private upsertWithdrawalSwitch(
    wallet: string,
    enabled: boolean,
    adminId: number | null,
  ) {
    return this.dataSource.query(
      `INSERT INTO public.firepay_withdrawal_settings (wallet, enabled, updated_by, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (wallet) DO UPDATE
         SET enabled = EXCLUDED.enabled,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
      [wallet, enabled, adminId],
    );
  }

  /**
   * A player asks to be paid out through FirePay.
   *
   * Same request as the normal withdrawal (same limits, turnover, phone and
   * one-at-a-time rules), tagged with the player's choice. Money is still sent
   * only when an admin clicks "Pay via FirePay" — this records the request.
   */
  async requestPlayerWithdrawal(args: {
    userId: number;
    gatewayId: number;
    amount: number;
    receiveNumber: string;
    payoutType?: 'CASHOUT' | 'SEND_MONEY';
  }) {
    await this.ensureWithdrawalSchema();
    const [gw] = await this.dataSource.query(
      `SELECT name FROM payment_gateways WHERE id = $1 AND is_active = TRUE LIMIT 1`,
      [args.gatewayId],
    );
    const wallet = walletFromGatewayName(gw?.name);
    if (!wallet) {
      throw new BadRequestException('FirePay cannot pay out to this method. Please choose bKash, Nagad, Rocket or Upay.');
    }
    if (!(await this.withdrawalSettings())[wallet]) {
      throw new BadRequestException(
        'FirePay withdrawals are not available for this wallet right now. Please choose another method.',
      );
    }
    if (!normaliseBdPhone(args.receiveNumber)) {
      throw new BadRequestException('Please use a valid Bangladesh mobile number.');
    }
    return this.wallet.requestWithdrawal({ ...args, requestedProvider: 'FIREPAY' });
  }

  /**
   * Send one PENDING withdrawal to FirePay.
   *
   * The row is moved to PROCESSING and COMMITTED before FirePay is called, so
   * a second click, a second admin or a retry can never send it twice. If
   * FirePay clearly refuses, it goes back to PENDING. If the answer is unclear
   * (timeout, 5xx, duplicate order) it STAYS PROCESSING: the payout may exist
   * at FirePay, and refunding the player then would pay them twice.
   */
  async sendWithdrawal(withdrawalId: number, adminId: number | null) {
    if (!this.client.configured) {
      throw new FirepayUnavailableException('FirePay is not configured.');
    }
    await this.ensureWithdrawalSchema();

    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    let row: any;
    let walletName: FirepayWallet;
    let phone: string;
    try {
      const rows = await qr.query(
        `SELECT w.id, w.withdrawal_code, w.amount, w.receive_number, w.status,
                w.provider, w.payout_type, g.name AS gateway_name
           FROM withdrawals w
           JOIN payment_gateways g ON g.id = w.gateway_id
          WHERE w.id = $1
          FOR UPDATE OF w`,
        [withdrawalId],
      );
      row = rows[0];
      if (!row) throw new NotFoundException('Withdrawal not found');
      if (row.status !== 'PENDING') {
        throw new BadRequestException(`Withdrawal is already ${row.status}`);
      }
      if (row.provider) {
        throw new BadRequestException('Withdrawal was already sent to a provider');
      }

      const w = walletFromGatewayName(row.gateway_name);
      if (!w) {
        throw new BadRequestException(
          `FirePay cannot pay out through "${row.gateway_name}". Approve it manually.`,
        );
      }
      walletName = w;

      if (!(await this.withdrawalSettings())[walletName]) {
        throw new BadRequestException(
          `FirePay payouts are switched off for ${walletName}. Turn them on in Gateways, or approve manually.`,
        );
      }

      const p = normaliseBdPhone(row.receive_number);
      if (!p) {
        throw new BadRequestException(
          `The payout number "${row.receive_number}" is not a valid Bangladesh mobile number.`,
        );
      }
      phone = p;

      await qr.query(
        `UPDATE withdrawals
            SET status = 'PROCESSING', provider = 'FIREPAY',
                provider_sent_at = NOW(), provider_error = NULL,
                provider_ref = NULL, provider_status = NULL,
                approved_by_admin_id = $2, updated_at = NOW()
          WHERE id = $1`,
        [withdrawalId, adminId],
      );
      await qr.commitTransaction();
    } catch (e) {
      await qr.rollbackTransaction();
      throw e;
    } finally {
      await qr.release();
    }

    const res = await this.client.createWithdrawal({
      amount: Number(row.amount),
      // Cash Out or Send Money, as the player chose.
      wallet: this.client.walletCode(walletName, row.payout_type ?? null),
      customer_phone: phone,
      order_id: row.withdrawal_code,
      callback_url: `${this.baseUrl()}/firepay/deposit/callback`,
    });

    if (res.ok) {
      const data = res.data;
      await this.dataSource.query(
        `UPDATE withdrawals
            SET provider_ref = $2, provider_status = $3, updated_at = NOW()
          WHERE id = $1`,
        [withdrawalId, data?.withdrawal_id ?? null, String(data?.status ?? 'pending')],
      );
      // FirePay normally answers `pending` (held for their backoffice), but if
      // it answered with a final state already, settle from it right away.
      const st = String(data?.status ?? '').toLowerCase();
      if (PAYOUT_PAID.has(st) || PAYOUT_DEAD.has(st)) {
        await this.reconcileOneWithdrawal(withdrawalId).catch(() => undefined);
      }
      return {
        sent: true,
        withdrawalId,
        status: 'PROCESSING',
        providerRef: data?.withdrawal_id ?? null,
        providerStatus: st || 'pending',
      };
    }

    // A 4xx other than DUPLICATE_ORDER is a clear "no": nothing was created.
    const definite =
      !!res.status &&
      res.status >= 400 &&
      res.status < 500 &&
      res.code !== 'DUPLICATE_ORDER';
    if (definite || res.code === 'NOT_CONFIGURED') {
      await this.dataSource.query(
        `UPDATE withdrawals
            SET status = 'PENDING', provider = NULL, provider_sent_at = NULL,
                provider_ref = NULL, provider_status = NULL,
                approved_by_admin_id = NULL, provider_error = $2, updated_at = NOW()
          WHERE id = $1 AND status = 'PROCESSING' AND provider_ref IS NULL`,
        [withdrawalId, `${res.code}: ${res.message}`],
      );
      throw new BadRequestException(
        `FirePay refused the payout: ${res.message || res.code}. The withdrawal is still Pending.`,
      );
    }

    await this.dataSource.query(
      `UPDATE withdrawals SET provider_error = $2, updated_at = NOW() WHERE id = $1`,
      [withdrawalId, `${res.code}: ${res.message}`],
    );
    this.logger.error(
      '[firepay] RECONCILE payout',
      `withdrawal=${row.withdrawal_code} ${res.code} ${res.message} — left PROCESSING ` +
        'because FirePay may have created it. Check the FirePay dashboard before resolving.',
    );
    throw new FirepayUnavailableException(
      'FirePay did not give a clear answer. The withdrawal is now Processing and was NOT refunded, ' +
        'because the payout may exist at FirePay. Do not send it again — check the FirePay dashboard, ' +
        'then use Resolve.',
    );
  }

  /** A `withdrawal.*` webhook. The body only says WHICH payout to re-check. */
  private async handleWithdrawalEvent(
    event: string,
    data: any,
    eventRowId?: number,
  ) {
    const codes = [data?.external_order_id, data?.external_wd_order_id, data?.order_id]
      .map((c) => String(c ?? '').trim())
      .filter(Boolean);
    if (!codes.length) {
      await this.closeEvent(eventRowId, 'NO_REFERENCE');
      return { received: true };
    }

    const [row] = await this.dataSource.query(
      `SELECT id, withdrawal_code, amount, receive_number, status, provider_ref
         FROM withdrawals
        WHERE provider = 'FIREPAY' AND withdrawal_code = ANY($1)
        LIMIT 1`,
      [codes],
    );
    if (!row) {
      await this.closeEvent(eventRowId, 'UNKNOWN_ORDER');
      this.logger.warn(`[firepay] ${event} for unknown payout ${codes.join(',')}`);
      return { received: true };
    }
    if (row.status !== 'PROCESSING') {
      await this.closeEvent(eventRowId, 'ALREADY_FINAL');
      return { received: true };
    }

    const ref = String(row.provider_ref || data?.withdrawal_id || '');
    if (!ref) {
      await this.closeEvent(eventRowId, 'NO_PROVIDER_ID');
      return { received: true };
    }

    const res = await this.client.getWithdrawal(ref);
    if (!res.ok) {
      await this.closeEvent(eventRowId, 'VERIFY_FAILED', res.message);
      return { received: true };
    }
    await this.applyWithdrawalState(row, res.data, eventRowId);
    return { received: true };
  }

  /**
   * Act on FirePay's authenticated answer about one payout.
   *
   * Before any money moves, the answer is checked to be about THIS withdrawal:
   * same order code, same amount, same phone. A mismatch changes nothing and
   * is logged for a human.
   */
  private async applyWithdrawalState(
    row: any,
    live: FirepayWithdrawal,
    eventRowId?: number,
  ): Promise<string> {
    const status = String(live.status ?? '').toLowerCase();
    const fail = async (outcome: string, note: string) => {
      await this.closeEvent(eventRowId, outcome, note, status);
      await this.dataSource
        .query(
          `UPDATE withdrawals SET provider_error = $2, updated_at = NOW() WHERE id = $1`,
          [row.id, `${outcome}: ${note}`],
        )
        .catch(() => undefined);
      this.logger.error(
        `[firepay] PAYOUT ${outcome} — not settled`,
        `withdrawal=${row.withdrawal_code} ${note}. Needs a human.`,
      );
      return outcome;
    };

    const liveCodes = [live.external_order_id, live.external_wd_order_id, live.order_id]
      .map((c) => String(c ?? '').trim())
      .filter(Boolean);
    if (!liveCodes.includes(row.withdrawal_code)) {
      return fail('IDENTITY_MISMATCH', `FirePay answered for ${liveCodes.join(',') || '?'}`);
    }
    if (row.provider_ref && live.withdrawal_id && String(live.withdrawal_id) !== String(row.provider_ref)) {
      return fail('IDENTITY_MISMATCH', `provider id ${live.withdrawal_id} != ${row.provider_ref}`);
    }
    const paidAmount = Number(live.amount ?? 0);
    if (Math.abs(paidAmount - Number(row.amount)) > 0.009) {
      return fail('AMOUNT_MISMATCH', `we sent ${row.amount}, FirePay reports ${paidAmount}`);
    }
    if (live.customer_phone) {
      const a = normaliseBdPhone(live.customer_phone);
      const b = normaliseBdPhone(row.receive_number);
      if (a && b && a !== b) {
        return fail('PHONE_MISMATCH', `we sent ${b}, FirePay reports ${a}`);
      }
    }

    await this.dataSource.query(
      `UPDATE withdrawals
          SET provider_ref = COALESCE(provider_ref, $2), provider_status = $3,
              updated_at = NOW()
        WHERE id = $1`,
      [row.id, live.withdrawal_id ?? null, status || null],
    );

    const settle = async (outcome: 'PAID' | 'FAILED', reason?: string) => {
      try {
        await this.wallet.settleProviderWithdrawal({
          withdrawalId: Number(row.id),
          outcome,
          reason,
          providerStatus: status,
          providerTrxId: live.agent_trx_id || live.trx_id || null,
        });
        const o = outcome === 'PAID' ? 'PAID' : 'REFUNDED';
        await this.closeEvent(eventRowId, o, null, status);
        this.logger.log(`[firepay] payout ${row.withdrawal_code} ${o}`);
        return o;
      } catch (e: any) {
        const [now] = await this.dataSource.query(
          `SELECT status FROM withdrawals WHERE id = $1`,
          [row.id],
        );
        if (now && now.status !== 'PROCESSING') {
          await this.closeEvent(eventRowId, 'ALREADY_FINAL', null, status);
          return 'ALREADY_FINAL';
        }
        await this.closeEvent(eventRowId, 'SETTLE_FAILED', e?.message, status);
        throw e;
      }
    };

    if (PAYOUT_PAID.has(status)) return settle('PAID');
    if (PAYOUT_DEAD.has(status)) {
      const why = live.reject_remarks || live.remarks;
      return settle(
        'FAILED',
        `Payout ${status}${why ? `: ${why}` : ''}. Amount refunded.`,
      );
    }
    // pending / processing — still with FirePay.
    await this.closeEvent(eventRowId, 'STILL_OPEN', null, status);
    return 'STILL_OPEN';
  }

  /** Re-check one sent payout against FirePay and settle it if it is final. */
  private async reconcileOneWithdrawal(withdrawalId: number): Promise<string> {
    const [row] = await this.dataSource.query(
      `SELECT id, withdrawal_code, amount, receive_number, status, provider_ref
         FROM withdrawals
        WHERE id = $1 AND provider = 'FIREPAY'`,
      [withdrawalId],
    );
    if (!row || row.status !== 'PROCESSING') return 'ALREADY_FINAL';
    if (!row.provider_ref) return 'NO_PROVIDER_ID';
    const res = await this.client.getWithdrawal(String(row.provider_ref));
    if (!res.ok) {
      this.logger.warn(
        `[firepay] could not verify payout ${row.withdrawal_code}: ${res.code} ${res.message}`,
      );
      return 'VERIFY_FAILED';
    }
    return this.applyWithdrawalState(row, res.data);
  }

  /**
   * Safety net for missed webhooks: checks every PROCESSING payout that has a
   * FirePay id. Safe to run often and from several processes — settling is
   * guarded by a row lock and a status check.
   */
  async reconcileWithdrawals(opts: { limit?: number } = {}) {
    if (!this.client.configured) return { checked: 0, settled: 0, unknown: 0 };
    await this.ensureWithdrawalSchema();
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = await this.dataSource.query(
      `SELECT id, withdrawal_code
         FROM withdrawals
        WHERE provider = 'FIREPAY' AND status = 'PROCESSING' AND provider_ref IS NOT NULL
        ORDER BY provider_sent_at ASC NULLS FIRST
        LIMIT $1`,
      [limit],
    );
    let settled = 0;
    for (const r of rows) {
      const out = await this.reconcileOneWithdrawal(Number(r.id)).catch((e) => {
        this.logger.warn(`[firepay] payout reconcile ${r.withdrawal_code}: ${e?.message}`);
        return 'ERROR';
      });
      if (out === 'PAID' || out === 'REFUNDED') settled++;
    }

    const [unknown] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM withdrawals
        WHERE provider = 'FIREPAY' AND status = 'PROCESSING' AND provider_ref IS NULL
          AND provider_sent_at < NOW() - INTERVAL '10 minutes'`,
    );
    if (unknown?.n > 0) {
      this.logger.warn(
        `[firepay] ${unknown.n} payout(s) are PROCESSING with no FirePay id — ` +
          'check the FirePay dashboard and use Resolve.',
      );
    }
    return { checked: rows.length, settled, unknown: unknown?.n ?? 0 };
  }

  @Cron('*/2 * * * *')
  async reconcileWithdrawalsCron() {
    try {
      await this.reconcileWithdrawals();
    } catch (e: any) {
      this.logger.warn(`[firepay] payout reconcile failed: ${e?.message}`);
    }
  }

  /**
   * Admin decision for a payout that is stuck PROCESSING without a clear
   * answer from FirePay.
   *   MARK_PAID — the admin saw it paid in the FirePay dashboard.
   *   REFUND    — the admin saw it was NOT created/paid. Refused when FirePay
   *               gave us an id, because then FirePay's own answer decides.
   */
  async resolveWithdrawal(
    withdrawalId: number,
    action: 'MARK_PAID' | 'REFUND',
    adminId: number | null,
    note?: string,
  ) {
    const [row] = await this.dataSource.query(
      `SELECT id, status, provider, provider_ref FROM withdrawals WHERE id = $1`,
      [withdrawalId],
    );
    if (!row) throw new NotFoundException('Withdrawal not found');
    if (row.provider !== 'FIREPAY' || row.status !== 'PROCESSING') {
      throw new BadRequestException('Only a FirePay payout in Processing can be resolved here.');
    }
    if (action === 'REFUND' && row.provider_ref) {
      throw new BadRequestException(
        'FirePay has this payout on record. It will be refunded automatically if FirePay rejects it.',
      );
    }
    const text = (note ?? '').trim().slice(0, 300);
    return this.wallet.settleProviderWithdrawal({
      withdrawalId,
      outcome: action === 'MARK_PAID' ? 'PAID' : 'FAILED',
      adminId,
      reason:
        action === 'REFUND'
          ? `Payout cancelled by admin${text ? `: ${text}` : ''}. Amount refunded.`
          : undefined,
      providerStatus: action === 'MARK_PAID' ? 'manual_paid' : 'manual_refund',
      providerTrxId: action === 'MARK_PAID' && text ? text.slice(0, 80) : null,
    });
  }

  // ── audit trail ──────────────────────────────────────────────────────

  private async recordEvent(e: {
    event: string;
    depositRef: string;
    orderId: string;
    claimedStatus: string | null;
    claimedAmount: number | null;
    raw: any;
    remoteIp?: string;
  }): Promise<number | undefined> {
    try {
      const [row] = await this.dataSource.query(
        `INSERT INTO public.firepay_webhook_events
           (event, deposit_id, external_order_id, claimed_status,
            claimed_amount, raw, remote_ip)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING id`,
        [
          e.event || null,
          e.depositRef || null,
          e.orderId || null,
          e.claimedStatus,
          e.claimedAmount,
          JSON.stringify(e.raw ?? {}),
          e.remoteIp ?? null,
        ],
      );
      return Number(row?.id);
    } catch (err: any) {
      // Logging must never break the handler — the endpoint still has to
      // answer 200 or FirePay keeps retrying.
      this.logger.warn(`[firepay] could not record webhook: ${err?.message}`);
      return undefined;
    }
  }

  private async closeEvent(
    id: number | undefined,
    outcome: string,
    note?: string | null,
    verifiedStatus?: string,
  ): Promise<void> {
    if (!id) return;
    await this.dataSource
      .query(
        `UPDATE public.firepay_webhook_events
            SET outcome = $2, note = COALESCE($3, note), verified_status = $4
          WHERE id = $1`,
        [id, outcome, note ?? null, verifiedStatus ?? null],
      )
      .catch(() => undefined);
  }
}
