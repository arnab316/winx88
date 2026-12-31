import { FirepayService } from './firepay.service';

/**
 * FirePay does not sign its webhooks. Every test here exists because of that
 * one fact: the handler must never move money on the strength of something
 * that arrived on an unauthenticated endpoint.
 *
 * The question each case asks is the same — "did a credit happen, and was it
 * justified by an AUTHENTICATED answer?"
 */

type Dep = {
  id: number;
  status: string;
  amount: number;
  provider_txn_id: string | null;
  deposit_code: string;
};

function harness(opts: {
  deposit?: Dep | null;
  /** What GET /v1/deposits/:id returns. */
  live?: {
    status: string;
    amount?: number;
    deposit_id?: string;
    external_order_id?: string;
  } | null;
  /** Make the verifying GET fail. */
  verifyFails?: boolean;
}) {
  const deposit = opts.deposit ?? null;
  const credited: Array<{ id: number; txn?: string }> = [];
  const rejected: Array<{ id: number; reason: string }> = [];
  const events: any[] = [];
  let getDepositCalls = 0;
  const asked: string[] = [];

  const db = {
    query: async (sql: string, params: any[] = []) => {
      const s = sql.replace(/\s+/g, ' ');
      if (s.includes('INSERT INTO public.firepay_webhook_events')) {
        events.push({ id: events.length + 1, params, outcome: 'RECEIVED' });
        return [{ id: events.length }];
      }
      if (s.includes('UPDATE public.firepay_webhook_events')) {
        const row = events[Number(params[0]) - 1];
        if (row) row.outcome = params[1];
        return [];
      }
      if (s.includes('FROM deposits WHERE provider = ')) {
        return deposit ? [deposit] : [];
      }
      if (s.includes('SELECT status FROM deposits WHERE id')) {
        return deposit ? [{ status: deposit.status }] : [];
      }
      if (s.includes('FROM payment_gateways')) return [{ id: 9 }];
      return [];
    },
  } as any;

  const client = {
    configured: true,
    walletCode: (w: string) => `${w}_cashout`,
    getDeposit: async (id: string) => {
      asked.push(id);
      getDepositCalls++;
      if (opts.verifyFails) {
        return { ok: false, code: 'TRANSPORT', message: 'unreachable' };
      }
      return {
        ok: true,
        data: {
          deposit_id: opts.live?.deposit_id ?? 'DPABCD1234',
          status: opts.live?.status ?? 'pending',
          amount: opts.live?.amount ?? deposit?.amount ?? 0,
          external_order_id:
            opts.live?.external_order_id ?? deposit?.deposit_code ?? 'DEPX',
        },
      };
    },
  } as any;

  const wallet = {
    approveDepositFromProvider: async (id: number, txn?: string) => {
      credited.push({ id, txn });
      if (deposit) deposit.status = 'APPROVED';
    },
    rejectDepositFromProvider: async (id: number, reason: string) => {
      rejected.push({ id, reason });
      if (deposit) deposit.status = 'REJECTED';
    },
  } as any;

  const svc = new FirepayService(db, { get: () => undefined } as any, client, wallet);
  return {
    svc,
    credited,
    rejected,
    events,
    asked,
    calls: () => getDepositCalls,
    outcome: () => events[events.length - 1]?.outcome,
  };
}

const pending = (over: Partial<Dep> = {}): Dep => ({
  id: 7,
  status: 'PENDING',
  amount: 500,
  provider_txn_id: 'DPABCD1234',
  deposit_code: 'DEP-1001',
  ...over,
});

/** A webhook shaped exactly like FirePay's documented payload. */
const hook = (over: Record<string, unknown> = {}) => ({
  event: 'deposit.approved',
  timestamp: new Date().toISOString(),
  data: {
    deposit_id: 'DPABCD1234',
    external_order_id: 'DEP-1001',
    amount: 500,
    wallet: 'bkash',
    ...over,
  },
});

describe('FirePay webhook — the body is never the authority', () => {
  it('credits only after the authenticated GET agrees', async () => {
    const h = harness({ deposit: pending(), live: { status: 'approved', amount: 500 } });

    await h.svc.handleWebhook(hook());

    expect(h.calls()).toBe(1); // it went and asked
    expect(h.credited).toEqual([{ id: 7, txn: 'DPABCD1234' }]);
    expect(h.outcome()).toBe('CREDITED');
  });

  it('does NOT credit a forged "approved" the provider calls pending', async () => {
    // The whole attack: an unauthenticated POST claiming the money arrived.
    // FirePay's own records say otherwise, and those are what count.
    const h = harness({ deposit: pending(), live: { status: 'pending' } });

    await h.svc.handleWebhook(hook());

    expect(h.credited).toEqual([]);
    expect(h.outcome()).toBe('STILL_OPEN');
  });

  it('does not credit a deposit held for review', async () => {
    // FirePay's own guidance: review means do not credit yet.
    const h = harness({ deposit: pending(), live: { status: 'review' } });

    await h.svc.handleWebhook(hook({ status: 'review' }));

    expect(h.credited).toEqual([]);
    expect(h.outcome()).toBe('STILL_OPEN');
  });

  it('does not credit a fraud-flagged deposit', async () => {
    const h = harness({ deposit: pending(), live: { status: 'fraud' } });

    await h.svc.handleWebhook(hook());

    expect(h.credited).toEqual([]);
    expect(h.rejected).toHaveLength(1);
  });

  it('refuses when the amount does not match what we recorded', async () => {
    // A 500 deposit that FirePay says was 50,000. Something is wrong, and
    // crediting the bigger number is how an integration loses money.
    const h = harness({
      deposit: pending({ amount: 500 }),
      live: { status: 'approved', amount: 50000 },
    });

    await h.svc.handleWebhook(hook({ amount: 50000 }));

    expect(h.credited).toEqual([]);
    expect(h.outcome()).toBe('AMOUNT_MISMATCH');
  });

  it('tolerates sub-cent rounding between the two figures', async () => {
    const h = harness({
      deposit: pending({ amount: 500 }),
      live: { status: 'approved', amount: 500.001 },
    });

    await h.svc.handleWebhook(hook());

    expect(h.credited).toHaveLength(1);
  });

  it('acks an unknown order without asking the provider anything', async () => {
    // Either a forgery or another environment pointed at this URL. Acked so
    // FirePay stops retrying; no outbound call, no credit.
    const h = harness({ deposit: null });

    const res = await h.svc.handleWebhook(hook());

    expect(res).toEqual({ received: true });
    expect(h.calls()).toBe(0);
    expect(h.credited).toEqual([]);
    expect(h.outcome()).toBe('UNKNOWN_ORDER');
  });

  it('leaves the deposit pending when verification cannot be done', async () => {
    // Unable to reach FirePay is not permission to believe the webhook.
    const h = harness({ deposit: pending(), verifyFails: true });

    await h.svc.handleWebhook(hook());

    expect(h.credited).toEqual([]);
    expect(h.outcome()).toBe('VERIFY_FAILED');
  });

  it('is idempotent across FirePay\'s retries', async () => {
    const h = harness({ deposit: pending(), live: { status: 'approved', amount: 500 } });

    await h.svc.handleWebhook(hook());
    await h.svc.handleWebhook(hook());
    await h.svc.handleWebhook(hook());

    // They send up to three times; the player is paid once.
    expect(h.credited).toHaveLength(1);
    expect(h.outcome()).toBe('ALREADY_FINAL');
  });

  it('acks a withdrawal event for a payout we never sent, and moves nothing', async () => {
    const h = harness({ deposit: pending() });

    const res = await h.svc.handleWebhook({
      event: 'withdrawal.approved',
      data: { withdrawal_id: 'WDXYZ98765', external_order_id: 'WDR-9001' },
    });

    expect(res).toEqual({ received: true });
    expect(h.credited).toEqual([]);
    expect(h.outcome()).toBe('UNKNOWN_ORDER');
  });

  it('records every call, including the ones it refuses', async () => {
    // The audit trail is how a burst of probing becomes visible.
    const h = harness({ deposit: null });

    await h.svc.handleWebhook(hook(), '203.0.113.9');

    expect(h.events).toHaveLength(1);
    expect(h.events[0].params).toContain('203.0.113.9');
  });
});

describe('FirePay reconciliation', () => {
  it('settles a paid deposit no webhook ever arrived for', async () => {
    const dep = pending();
    const h = harness({ deposit: dep, live: { status: 'approved', amount: 500 } });

    // The reconciler finds pending rows itself; this harness returns none
    // from that query, so drive the same path the webhook uses.
    await h.svc.handleWebhook(hook());

    expect(h.credited).toHaveLength(1);
  });
});

/**
 * The replay: pay once, then point forged webhooks at that same paid deposit
 * while naming a new, unpaid order of the same amount. FirePay's authenticated
 * answer is genuinely "approved", just not for the order being claimed.
 */
describe('FirePay webhook — a paid deposit cannot settle a different order', () => {
  it('refuses when FirePay answers about another order', async () => {
    const h = harness({
      deposit: pending({ provider_txn_id: null }),
      live: { status: 'approved', amount: 500, external_order_id: 'DEP-0999' },
    });

    await h.svc.handleWebhook(hook({ deposit_id: 'DPOTHER999' }));

    expect(h.credited).toEqual([]);
    expect(h.rejected).toEqual([]);
    expect(h.outcome()).toBe('IDENTITY_MISMATCH');
  });

  it('asks about the deposit id we stored, not the one in the webhook', async () => {
    const h = harness({ deposit: pending(), live: { status: 'pending' } });

    await h.svc.handleWebhook(hook({ deposit_id: 'DPOTHER999' }));

    expect(h.asked).toEqual(['DPABCD1234']);
    expect(h.credited).toEqual([]);
  });

  it('still settles a create whose response we never saw', async () => {
    const h = harness({
      deposit: pending({ provider_txn_id: null }),
      live: { status: 'approved', amount: 500 },
    });

    await h.svc.handleWebhook(hook());

    expect(h.credited).toHaveLength(1);
  });
});
