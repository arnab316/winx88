import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';

/** Wallets FirePay settles in Bangladesh. */
export type FirepayWallet = 'bkash' | 'nagad' | 'rocket' | 'upay';

export const FIREPAY_WALLETS: FirepayWallet[] = [
  'bkash',
  'nagad',
  'rocket',
  'upay',
];

export interface FirepayDeposit {
  deposit_id: string;
  order_id: string;
  /** Our own order_id, echoed. This is what matches a deposit to a player. */
  external_order_id: string;
  status: string;
  amount: number;
  fee_percent?: number;
  fee_amount?: number;
  client_amount?: number;
  wallet: string;
  wallet_label?: string;
  agent_number?: string;
  payment_url?: string;
  customer_trx_id?: string;
  expires_at?: string;
  approved_at?: string;
  created_at?: string;
}

export interface FirepayWithdrawal {
  withdrawal_id: string;
  order_id?: string;
  /** Our own order_id, echoed (the withdrawal_code). */
  external_order_id?: string;
  external_wd_order_id?: string;
  status: string;
  amount: number;
  fee_percent?: number;
  fee_amount?: number;
  client_amount?: number;
  wallet: string;
  customer_phone?: string;
  agent_trx_id?: string;
  trx_id?: string;
  reject_remarks?: string;
  remarks?: string;
  approved_at?: string;
  rejected_at?: string;
  created_at?: string;
}

/** Transport and provider errors are RETURNED, never thrown. */
export type FirepayOk<T> = { ok: true; data: T };
export type FirepayErr = {
  ok: false;
  /** Provider error code, or a synthetic one for transport failures. */
  code: string;
  message: string;
  /** HTTP status, when there was one. */
  status?: number;
};
export type FirepayResult<T> = FirepayOk<T> | FirepayErr;

/**
 * HTTP client for the FIREPAY Gateway (BDT, API v1).
 *
 * Authentication is a bearer API key. There is no request signing and — the
 * part that shapes the whole integration — **no webhook signing either**.
 * FirePay's spec defines the webhook as a plain unauthenticated POST, so
 * nothing that arrives on the callback endpoint can be trusted on its own.
 *
 * That is why `getDeposit` matters as much as `createDeposit`: it is the only
 * authenticated way to learn a deposit's real status, and it is what the
 * service credits from.
 */
@Injectable()
export class FirepayClient {
  private readonly logger = new Logger(FirepayClient.name);

  constructor(private readonly config: ConfigService) {}

  private base(): string {
    return (
      this.config.get<string>('FIREPAY_API_BASE') ?? 'https://firepay.online/v1'
    ).replace(/\/+$/, '');
  }

  private apiKey(): string {
    return this.config.get<string>('FIREPAY_API_KEY') ?? '';
  }

  get configured(): boolean {
    return !!this.apiKey() && !!this.base();
  }

  /**
   * Wallet code sent on create.
   *
   * Plain `bkash` already means Cash Out, but the explicit `_cashout` suffix
   * is sent so the choice is visible in the request rather than inherited
   * from a default that could change. Set FIREPAY_CHANNEL=personal to route
   * to the c8pay page instead.
   */
  walletCode(wallet: FirepayWallet, payoutType?: 'CASHOUT' | 'SEND_MONEY' | null): string {
    // A payout carries the player's own choice: Cash Out -> `_cashout`,
    // Send Money -> `_personal`. Deposits, and withdrawals made before the
    // player could choose, follow FIREPAY_CHANNEL as before.
    if (payoutType === 'SEND_MONEY') return `${wallet}_personal`;
    if (payoutType === 'CASHOUT') return `${wallet}_cashout`;
    const channel = (
      this.config.get<string>('FIREPAY_CHANNEL') ?? 'cashout'
    ).toLowerCase();
    return channel === 'personal' ? `${wallet}_personal` : `${wallet}_cashout`;
  }

  // ── transport ────────────────────────────────────────────────────────

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<FirepayResult<T>> {
    if (!this.configured) {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        message: 'FIREPAY_API_KEY / FIREPAY_API_BASE are not set',
      };
    }

    try {
      const res = await axios.request({
        method,
        url: `${this.base()}${path}`,
        headers: {
          Authorization: `Bearer ${this.apiKey()}`,
          'Content-Type': 'application/json',
        },
        data: body,
        timeout: 20_000,
        // Non-2xx is read, not thrown: FirePay puts the useful reason in the
        // body, and axios would otherwise discard it behind a generic error.
        validateStatus: () => true,
      });

      const payload = res.data ?? {};
      if (payload?.success === true) {
        return { ok: true, data: payload.data as T };
      }

      // FirePay's own error has { error: { code, message } }. Anything else
      // (an IP block, a WAF page, a wrong key) has no such body, so the raw
      // start of it is logged — server side only, never sent to the player.
      if (!payload?.error) {
        const raw =
          typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? {});
        this.logger.error(
          `[firepay] ${method} ${path} -> HTTP ${res.status} with no error body. ` +
            `Response starts: ${raw.replace(/\s+/g, ' ').slice(0, 300)}`,
        );
      }

      return {
        ok: false,
        code: payload?.error?.code ?? `HTTP_${res.status}`,
        message: payload?.error?.message ?? `FirePay returned ${res.status}`,
        status: res.status,
      };
    } catch (err: any) {
      // A timeout is the dangerous one: the deposit may well have been
      // created at FirePay. The caller must not assume it was not.
      return {
        ok: false,
        code: err?.code === 'ECONNABORTED' ? 'TIMEOUT' : 'TRANSPORT',
        message: err?.message ?? 'FirePay is unreachable',
      };
    }
  }

  /**
   * Create a deposit and get the hosted payment page.
   *
   * `order_id` must be unique per client — ours is the deposit_code, which
   * is already unique and is what comes back as external_order_id.
   */
  createDeposit(p: {
    amount: number;
    wallet: string;
    order_id: string;
    return_url: string;
    callback_url?: string;
  }): Promise<FirepayResult<FirepayDeposit>> {
    return this.call<FirepayDeposit>('POST', '/deposits', {
      amount: p.amount,
      wallet: p.wallet,
      order_id: p.order_id,
      return_url: p.return_url,
      ...(p.callback_url ? { callback_url: p.callback_url } : {}),
    });
  }

  /**
   * The authoritative status of one deposit.
   *
   * This is the ONLY statement about a deposit that is authenticated, so it
   * is the only one allowed to move money. Everything the webhook says is
   * treated as an unverified claim until this agrees with it.
   */
  getDeposit(depositId: string): Promise<FirepayResult<FirepayDeposit>> {
    return this.call<FirepayDeposit>(
      'GET',
      `/deposits/${encodeURIComponent(depositId)}`,
    );
  }

  // ── payouts (withdrawals) ───────────────────────────────────────────

  /**
   * Ask FirePay to pay a player. FirePay holds it as `pending` until their
   * backoffice releases it, so a successful call is "accepted", not "paid".
   *
   * `order_id` must be unique per client; ours is the withdrawal_code, which
   * also comes back as `external_order_id` and is what ties a webhook to a row.
   */
  createWithdrawal(p: {
    amount: number;
    wallet: string;
    customer_phone: string;
    order_id: string;
    callback_url?: string;
  }): Promise<FirepayResult<FirepayWithdrawal>> {
    return this.call<FirepayWithdrawal>('POST', '/withdrawals', {
      amount: p.amount,
      wallet: p.wallet,
      customer_phone: p.customer_phone,
      order_id: p.order_id,
      external_wd_order_id: p.order_id,
      ...(p.callback_url ? { callback_url: p.callback_url } : {}),
    });
  }

  /** The authoritative status of one payout (the only one allowed to move money). */
  getWithdrawal(withdrawalId: string): Promise<FirepayResult<FirepayWithdrawal>> {
    return this.call<FirepayWithdrawal>(
      'GET',
      `/withdrawals/${encodeURIComponent(withdrawalId)}`,
    );
  }
}
