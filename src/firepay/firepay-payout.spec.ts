import { BadRequestException } from '@nestjs/common';
import {
  FirepayService,
  FirepayUnavailableException,
  normaliseBdPhone,
  walletFromGatewayName,
} from './firepay.service';

/**
 * FirePay payouts move real money out, and FirePay does not sign webhooks.
 * Each case asks one of two questions:
 *   - could the same withdrawal be sent twice?
 *   - could money be released/refunded on something that was not FirePay's
 *     authenticated answer about THIS withdrawal?
 */

type Wd = {
  id: number;
  withdrawal_code: string;
  amount: number;
  receive_number: string;
  status: string;
  provider: string | null;
  provider_ref: string | null;
  gateway_name: string;
};

const baseWd = (over: Partial<Wd> = {}): Wd => ({
  id: 5,
  withdrawal_code: 'WD-1001',
  amount: 1000,
  receive_number: '+8801712345678',
  status: 'PENDING',
  provider: null,
  provider_ref: null,
  gateway_name: 'bKash',
  ...over,
});

function harness(opts: {
  wd?: Wd;
  switches?: Array<{ wallet: string; enabled: boolean }>;
  create?: any;
  live?: any;
  verifyFails?: boolean;
}) {
  const wd = opts.wd ?? baseWd();
  const switches = opts.switches ?? [{ wallet: 'bkash', enabled: true }];
  const sql: string[] = [];
  const events: any[] = [];
  const settled: any[] = [];
  const sent: any[] = [];
  let statusWhenSent: string | null = null;

  const apply = (s: string, params: any[]) => {
    if (s.includes("SET status = 'PROCESSING'")) {
      wd.status = 'PROCESSING';
      wd.provider = 'FIREPAY';
      wd.provider_ref = null;
    } else if (s.includes("SET status = 'PENDING'")) {
      if (wd.status === 'PROCESSING' && !wd.provider_ref) {
        wd.status = 'PENDING';
        wd.provider = null;
      }
    } else if (s.includes('SET provider_ref = $2, provider_status = $3')) {
      wd.provider_ref = params[1];
    } else if (s.includes('SET provider_ref = COALESCE(provider_ref, $2)')) {
      wd.provider_ref ??= params[1];
    }
  };

  const route = (s: string, params: any[]) => {
    sql.push(s);
    if (s.includes('INSERT INTO public.firepay_webhook_events')) {
      events.push({ params, outcome: 'RECEIVED' });
      return [{ id: events.length }];
    }
    if (s.includes('UPDATE public.firepay_webhook_events')) {
      const e = events[Number(params[0]) - 1];
      if (e) e.outcome = params[1];
      return [];
    }
    if (s.includes('SELECT wallet, enabled FROM public.firepay_withdrawal_settings')) {
      return switches;
    }
    if (s.includes('FOR UPDATE OF w')) return [{ ...wd }];
    if (s.includes('FROM withdrawals WHERE provider = ')) {
      return params[0]?.includes(wd.withdrawal_code) && wd.provider ? [{ ...wd }] : [];
    }
    if (s.includes("FROM withdrawals WHERE id = $1 AND provider = 'FIREPAY'")) {
      return [{ ...wd }];
    }
    if (s.includes('SELECT id, status, provider, provider_ref FROM withdrawals')) {
      return [{ ...wd }];
    }
    if (s.includes('SELECT status FROM withdrawals')) return [{ status: wd.status }];
    apply(s, params);
    return [];
  };

  const qr = {
    connect: async () => undefined,
    startTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    release: async () => undefined,
    query: async (q: string, p: any[] = []) => route(q.replace(/\s+/g, ' '), p),
  };
  const db = {
    createQueryRunner: () => qr,
    query: async (q: string, p: any[] = []) => route(q.replace(/\s+/g, ' '), p),
  } as any;

  const client = {
    configured: true,
    walletCode: (w: string) => `${w}_cashout`,
    createWithdrawal: async (p: any) => {
      statusWhenSent = wd.status;
      sent.push(p);
      return (
        opts.create ?? {
          ok: true,
          data: { withdrawal_id: 'WDFP0001', status: 'pending', amount: p.amount },
        }
      );
    },
    getWithdrawal: async () => {
      if (opts.verifyFails) return { ok: false, code: 'TRANSPORT', message: 'down' };
      return {
        ok: true,
        data: {
          withdrawal_id: 'WDFP0001',
          external_order_id: wd.withdrawal_code,
          status: 'pending',
          amount: wd.amount,
          wallet: 'bkash_cashout',
          customer_phone: '01712345678',
          ...(opts.live ?? {}),
        },
      };
    },
  } as any;

  const wallet = {
    settleProviderWithdrawal: async (a: any) => {
      settled.push(a);
      wd.status = a.outcome === 'PAID' ? 'APPROVED' : 'REJECTED';
    },
  } as any;

  const config = {
    get: (k: string) => (k === 'FIREPAY_CALLBACK_BASE' ? 'https://api.example.test' : undefined),
  } as any;

  const svc = new FirepayService(db, config, client, wallet);
  return {
    svc,
    wd,
    sql,
    sent,
    settled,
    events,
    statusWhenSent: () => statusWhenSent,
    outcome: () => events[events.length - 1]?.outcome,
  };
}

const hook = (code = 'WD-1001', event = 'withdrawal.approved') => ({
  event,
  data: { withdrawal_id: 'WDFP0001', external_order_id: code, status: 'approved' },
});

describe('helpers', () => {
  it('normalises Bangladesh numbers and rejects junk', () => {
    expect(normaliseBdPhone('+8801712345678')).toBe('01712345678');
    expect(normaliseBdPhone('8801712345678')).toBe('01712345678');
    expect(normaliseBdPhone('1712345678')).toBe('01712345678');
    expect(normaliseBdPhone('01712-345678')).toBe('01712345678');
    expect(normaliseBdPhone('12345')).toBeNull();
    expect(normaliseBdPhone('02712345678')).toBeNull();
    expect(normaliseBdPhone(null)).toBeNull();
  });

  it('maps gateway names to wallets, and refuses the rest', () => {
    expect(walletFromGatewayName('bKash')).toBe('bkash');
    expect(walletFromGatewayName('Nagad')).toBe('nagad');
    expect(walletFromGatewayName('Rocket')).toBe('rocket');
    expect(walletFromGatewayName('Upay')).toBe('upay');
    expect(walletFromGatewayName('USDT TRC20')).toBeNull();
  });
});

describe('payout switch', () => {
  it('is OFF for every wallet until an admin turns it on', async () => {
    const h = harness({ switches: [] });
    expect(await h.svc.withdrawalSettings()).toEqual({
      bkash: false, nagad: false, rocket: false, upay: false,
    });
  });
});

describe('sendWithdrawal', () => {
  it('refuses when the wallet switch is off, and calls FirePay never', async () => {
    const h = harness({ switches: [] });
    await expect(h.svc.sendWithdrawal(5, 1)).rejects.toBeInstanceOf(BadRequestException);
    expect(h.sent).toHaveLength(0);
    expect(h.wd.status).toBe('PENDING');
  });

  it('refuses a gateway FirePay cannot pay through', async () => {
    const h = harness({ wd: baseWd({ gateway_name: 'USDT TRC20' }) });
    await expect(h.svc.sendWithdrawal(5, 1)).rejects.toThrow(/cannot pay out/);
    expect(h.sent).toHaveLength(0);
  });

  it('refuses an invalid phone number before anything is changed', async () => {
    const h = harness({ wd: baseWd({ receive_number: '12345' }) });
    await expect(h.svc.sendWithdrawal(5, 1)).rejects.toThrow(/valid Bangladesh/);
    expect(h.sent).toHaveLength(0);
    expect(h.wd.status).toBe('PENDING');
  });

  it('refuses a withdrawal that is not PENDING (no double send)', async () => {
    const h = harness({ wd: baseWd({ status: 'PROCESSING', provider: 'FIREPAY' }) });
    await expect(h.svc.sendWithdrawal(5, 1)).rejects.toThrow(/already PROCESSING/);
    expect(h.sent).toHaveLength(0);
  });

  it('marks it PROCESSING before calling FirePay, then stores their id', async () => {
    const h = harness({});
    const res = await h.svc.sendWithdrawal(5, 1);

    expect(h.statusWhenSent()).toBe('PROCESSING');
    expect(h.sent[0]).toMatchObject({
      amount: 1000,
      wallet: 'bkash_cashout',
      customer_phone: '01712345678',
      order_id: 'WD-1001',
    });
    expect(h.wd.provider_ref).toBe('WDFP0001');
    expect(res).toMatchObject({ sent: true, status: 'PROCESSING', providerRef: 'WDFP0001' });
    expect(h.settled).toHaveLength(0); // sending never moves money
  });

  it('puts it back to PENDING when FirePay clearly refuses', async () => {
    const h = harness({
      create: { ok: false, code: 'INVALID_PHONE', message: 'bad phone', status: 400 },
    });
    await expect(h.svc.sendWithdrawal(5, 1)).rejects.toBeInstanceOf(BadRequestException);
    expect(h.wd.status).toBe('PENDING');
    expect(h.wd.provider).toBeNull();
    expect(h.settled).toHaveLength(0);
  });

  it('keeps it PROCESSING (no refund) when FirePay does not answer', async () => {
    const h = harness({ create: { ok: false, code: 'TIMEOUT', message: 'timed out' } });
    await expect(h.svc.sendWithdrawal(5, 1)).rejects.toBeInstanceOf(FirepayUnavailableException);
    expect(h.wd.status).toBe('PROCESSING');
    expect(h.sql.some((q) => q.includes("SET status = 'PENDING'"))).toBe(false);
    expect(h.settled).toHaveLength(0);
  });

  it('treats DUPLICATE_ORDER as unclear, not as a refusal', async () => {
    const h = harness({
      create: { ok: false, code: 'DUPLICATE_ORDER', message: 'dup', status: 409 },
    });
    await expect(h.svc.sendWithdrawal(5, 1)).rejects.toBeInstanceOf(FirepayUnavailableException);
    expect(h.wd.status).toBe('PROCESSING');
  });
});

describe('payout webhook — the body is never the authority', () => {
  const processing = () => baseWd({ status: 'PROCESSING', provider: 'FIREPAY', provider_ref: 'WDFP0001' });

  it('pays out when FirePay itself says approved', async () => {
    const h = harness({
      wd: processing(),
      live: { status: 'approved', agent_trx_id: 'TRX9' },
    });
    await h.svc.handleWebhook(hook());
    expect(h.settled).toEqual([
      expect.objectContaining({ withdrawalId: 5, outcome: 'PAID', providerTrxId: 'TRX9' }),
    ]);
    expect(h.outcome()).toBe('PAID');
  });

  it('does nothing on a forged "approved" when FirePay says pending', async () => {
    const h = harness({ wd: processing(), live: { status: 'pending' } });
    await h.svc.handleWebhook(hook());
    expect(h.settled).toHaveLength(0);
    expect(h.outcome()).toBe('STILL_OPEN');
  });

  it('refunds when FirePay itself says rejected', async () => {
    const h = harness({
      wd: processing(),
      live: { status: 'rejected', reject_remarks: 'wallet closed' },
    });
    await h.svc.handleWebhook(hook('WD-1001', 'withdrawal.rejected'));
    expect(h.settled[0]).toMatchObject({ outcome: 'FAILED' });
    expect(h.settled[0].reason).toMatch(/wallet closed/);
    expect(h.outcome()).toBe('REFUNDED');
  });

  it('refunds when FirePay says expired', async () => {
    const h = harness({ wd: processing(), live: { status: 'expired' } });
    await h.svc.handleWebhook(hook('WD-1001', 'withdrawal.expired'));
    expect(h.settled[0]).toMatchObject({ outcome: 'FAILED' });
  });

  it('does not settle when the amount differs', async () => {
    const h = harness({ wd: processing(), live: { status: 'approved', amount: 10 } });
    await h.svc.handleWebhook(hook());
    expect(h.settled).toHaveLength(0);
    expect(h.outcome()).toBe('AMOUNT_MISMATCH');
  });

  it('does not settle when FirePay answers about a different order', async () => {
    const h = harness({
      wd: processing(),
      live: { status: 'approved', external_order_id: 'WD-OTHER' },
    });
    await h.svc.handleWebhook(hook());
    expect(h.settled).toHaveLength(0);
    expect(h.outcome()).toBe('IDENTITY_MISMATCH');
  });

  it('does not settle when the phone number differs', async () => {
    const h = harness({
      wd: processing(),
      live: { status: 'approved', customer_phone: '01999999999' },
    });
    await h.svc.handleWebhook(hook());
    expect(h.settled).toHaveLength(0);
    expect(h.outcome()).toBe('PHONE_MISMATCH');
  });

  it('does nothing when it cannot verify', async () => {
    const h = harness({ wd: processing(), verifyFails: true });
    await h.svc.handleWebhook(hook());
    expect(h.settled).toHaveLength(0);
    expect(h.outcome()).toBe('VERIFY_FAILED');
  });

  it('ignores a payout we never sent', async () => {
    const h = harness({ wd: processing() });
    await h.svc.handleWebhook(hook('WD-NOPE'));
    expect(h.settled).toHaveLength(0);
    expect(h.outcome()).toBe('UNKNOWN_ORDER');
  });

  it('ignores a duplicate webhook for a payout already settled', async () => {
    const wd = processing();
    wd.status = 'APPROVED';
    const h = harness({ wd, live: { status: 'approved' } });
    await h.svc.handleWebhook(hook());
    expect(h.settled).toHaveLength(0);
    expect(h.outcome()).toBe('ALREADY_FINAL');
  });
});

describe('resolveWithdrawal', () => {
  it('lets an admin mark a stuck payout as paid', async () => {
    const h = harness({ wd: baseWd({ status: 'PROCESSING', provider: 'FIREPAY' }) });
    await h.svc.resolveWithdrawal(5, 'MARK_PAID', 3, 'TRX-ABC');
    expect(h.settled[0]).toMatchObject({ outcome: 'PAID', adminId: 3, providerTrxId: 'TRX-ABC' });
  });

  it('lets an admin refund a payout FirePay has no record of', async () => {
    const h = harness({ wd: baseWd({ status: 'PROCESSING', provider: 'FIREPAY' }) });
    await h.svc.resolveWithdrawal(5, 'REFUND', 3, 'not in dashboard');
    expect(h.settled[0]).toMatchObject({ outcome: 'FAILED', adminId: 3 });
  });

  it('refuses to refund when FirePay holds the payout (it could still be paid)', async () => {
    const h = harness({
      wd: baseWd({ status: 'PROCESSING', provider: 'FIREPAY', provider_ref: 'WDFP0001' }),
    });
    await expect(h.svc.resolveWithdrawal(5, 'REFUND', 3)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(h.settled).toHaveLength(0);
  });

  it('refuses anything that is not a Processing FirePay payout', async () => {
    const h = harness({});
    await expect(h.svc.resolveWithdrawal(5, 'MARK_PAID', 3)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('player asks for a FirePay withdrawal', () => {
  const make = (gatewayName: string, switches: Array<{ wallet: string; enabled: boolean }>) => {
    const requested: any[] = [];
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM payment_gateways')) return [{ name: gatewayName }];
        if (sql.includes('firepay_withdrawal_settings')) return switches;
        return [];
      },
    } as any;
    const wallet = {
      requestWithdrawal: async (dto: any) => {
        requested.push(dto);
        return { withdrawalId: 9 };
      },
    } as any;
    const svc = new FirepayService(db, { get: () => undefined } as any, { configured: true } as any, wallet);
    return { svc, requested };
  };
  const ask = { userId: 1, gatewayId: 1, amount: 600, receiveNumber: '01712345678' };

  it('records the request tagged FIREPAY when the wallet is on', async () => {
    const h = make('bKash', [{ wallet: 'bkash', enabled: true }]);
    await h.svc.requestPlayerWithdrawal(ask);
    expect(h.requested[0]).toMatchObject({ ...ask, requestedProvider: 'FIREPAY' });
  });

  it('refuses when FirePay withdrawals are off for that wallet', async () => {
    const h = make('Nagad', []);
    await expect(h.svc.requestPlayerWithdrawal(ask)).rejects.toThrow(/not available/);
    expect(h.requested).toHaveLength(0);
  });

  it('refuses a method FirePay cannot pay to', async () => {
    const h = make('USDT TRC20', [{ wallet: 'bkash', enabled: true }]);
    await expect(h.svc.requestPlayerWithdrawal(ask)).rejects.toThrow(/cannot pay out/);
  });

  it('refuses a number that is not a Bangladesh mobile', async () => {
    const h = make('bKash', [{ wallet: 'bkash', enabled: true }]);
    await expect(h.svc.requestPlayerWithdrawal({ ...ask, receiveNumber: '123' })).rejects.toThrow(/valid Bangladesh/);
  });
});
