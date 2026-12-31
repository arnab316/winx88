import { BadRequestException } from '@nestjs/common';
import { WalletService } from './wallet.service';

/**
 * One withdrawal at a time. The check has to run AFTER the wallet row is
 * locked, so two requests sent together cannot both read "none pending".
 */
describe('WalletService.requestWithdrawal — one pending withdrawal at a time', () => {
  const svc = Object.create(WalletService.prototype) as any;

  const runner = (opts: {
    pending?: Array<{ withdrawal_code: string; amount: string }>;
    gatewayName?: string;
    typeRows?: Array<{ wallet: string; payout_type: string; enabled: boolean }>;
  }) => {
    const order: string[] = [];
    const inserted: any[] = [];
    const updates: Array<{ sql: string; params: any[] }> = [];
    const qr = {
      order,
      inserted,
      updates,
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('SELECT account_status')) return [{ account_status: 'ACTIVE' }];
        if (sql.includes('FROM payment_gateways')) return [{ id: 1, name: opts.gatewayName ?? 'bKash' }];
        if (sql.includes('FROM public.withdrawal_payout_types')) return opts.typeRows ?? [];
        if (sql.includes('UPDATE withdrawals SET payout_type')) {
          updates.push({ sql, params });
          return [];
        }
        if (sql.includes('total_deposited')) return [{ total_deposited: '5000' }];
        if (sql.includes('any_verified')) return [{ any_verified: true }];
        if (sql.includes('FROM wallets') && sql.includes('FOR UPDATE')) {
          order.push('lock');
          return [{ id: 9, balance: '5200.76', bonus_balance: '0', locked_balance: '0' }];
        }
        if (sql.includes("status IN ('PENDING', 'PROCESSING')") && sql.includes('FROM withdrawals')) {
          order.push('pending-check');
          return opts.pending ?? [];
        }
        if (sql.includes('INSERT INTO withdrawals')) {
          inserted.push(sql);
          return [{ id: 107 }];
        }
        return [];
      }),
    };
    return qr;
  };

  const request = { userId: 316, gatewayId: 1, amount: 1000, receiveNumber: '01909544913' } as any;

  const wire = (qr: any) => {
    svc.dataSource = { createQueryRunner: () => qr, query: jest.fn(async () => []) };
    svc.assertTierChannelAllowed = jest.fn(async () => undefined);
    svc.getTierLimits = jest.fn(async () => null);
    svc.gameValidation = { ensureNoPendingBets: jest.fn(async () => undefined) };
    svc.turnoverService = { ensureNoActiveReqs: jest.fn(async () => undefined) };
    svc.financialLedger = { write: jest.fn(async () => undefined) };
    svc.notifyAdminsPendingRequest = jest.fn(async () => undefined);
  };

  it('refuses a second request while one is still pending, and says which', async () => {
    const qr = runner({ pending: [{ withdrawal_code: 'WD-20261219-T3J9BOGS', amount: '1000.00' }] });
    wire(qr);

    await expect(svc.requestWithdrawal(request)).rejects.toThrow(BadRequestException);
    await expect(svc.requestWithdrawal(request)).rejects.toThrow(/WD-20261219-T3J9BOGS/);
    expect(qr.inserted).toHaveLength(0);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
  });

  it('allows the request when nothing is pending', async () => {
    const qr = runner({});
    wire(qr);

    const res = await svc.requestWithdrawal(request);

    expect(res.withdrawalId).toBe(107);
    expect(qr.inserted).toHaveLength(1);
  });

  it('looks for a pending withdrawal only after locking the wallet', async () => {
    const qr = runner({});
    wire(qr);

    await svc.requestWithdrawal(request);

    expect(qr.order).toEqual(['lock', 'pending-check']);
  });
});

describe('WalletService.requestWithdrawal — Cash Out / Send Money', () => {
  const svc = Object.create(WalletService.prototype) as any;
  const request = { userId: 316, gatewayId: 1, amount: 1000, receiveNumber: '01909544913' } as any;

  const make = (opts: {
    gatewayName?: string;
    typeRows?: Array<{ wallet: string; payout_type: string; enabled: boolean }>;
  }) => {
    const updates: any[] = [];
    let inserted = 0;
    const qr = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('SELECT account_status')) return [{ account_status: 'ACTIVE' }];
        if (sql.includes('FROM payment_gateways')) return [{ id: 1, name: opts.gatewayName ?? 'bKash' }];
        if (sql.includes('FROM public.withdrawal_payout_types')) return opts.typeRows ?? [];
        if (sql.includes('UPDATE withdrawals SET payout_type')) updates.push(params);
        if (sql.includes('total_deposited')) return [{ total_deposited: '5000' }];
        if (sql.includes('any_verified')) return [{ any_verified: true }];
        if (sql.includes('FROM wallets') && sql.includes('FOR UPDATE')) {
          return [{ id: 9, balance: '5200', bonus_balance: '0', locked_balance: '0' }];
        }
        if (sql.includes('INSERT INTO withdrawals')) {
          inserted++;
          return [{ id: 108 }];
        }
        return [];
      }),
    };
    svc.dataSource = { createQueryRunner: () => qr, query: jest.fn(async () => []) };
    svc.assertTierChannelAllowed = jest.fn(async () => undefined);
    svc.getTierLimits = jest.fn(async () => null);
    svc.gameValidation = { ensureNoPendingBets: jest.fn(async () => undefined) };
    svc.turnoverService = { ensureNoActiveReqs: jest.fn(async () => undefined) };
    svc.financialLedger = { write: jest.fn(async () => undefined) };
    svc.notifyAdminsPendingRequest = jest.fn(async () => undefined);
    return { updates, inserted: () => inserted };
  };

  it('saves Cash Out when the player sends nothing (old pages)', async () => {
    const h = make({});
    await svc.requestWithdrawal(request);
    expect(h.updates).toEqual([['CASHOUT', 108]]);
  });

  it('refuses Send Money until an admin turns it on, and suggests Cash Out', async () => {
    const h = make({});
    await expect(svc.requestWithdrawal({ ...request, payoutType: 'SEND_MONEY' })).rejects.toThrow(
      /Send Money is not available for bKash.*Cash Out/,
    );
    expect(h.inserted()).toBe(0);
  });

  it('allows Send Money once it is on, and saves it', async () => {
    const h = make({ typeRows: [{ wallet: 'bkash', payout_type: 'SEND_MONEY', enabled: true }] });
    await svc.requestWithdrawal({ ...request, payoutType: 'SEND_MONEY' });
    expect(h.updates).toEqual([['SEND_MONEY', 108]]);
  });

  it('refuses Cash Out when an admin turned it off', async () => {
    const h = make({ typeRows: [{ wallet: 'nagad', payout_type: 'CASHOUT', enabled: false }], gatewayName: 'Nagad' });
    await expect(svc.requestWithdrawal(request)).rejects.toThrow(/Cash Out is not available for Nagad/);
    expect(h.inserted()).toBe(0);
  });

  it('saves no type for a gateway that is not a mobile wallet', async () => {
    const h = make({ gatewayName: 'Bank Transfer' });
    await svc.requestWithdrawal(request);
    expect(h.updates).toEqual([]);
    expect(h.inserted()).toBe(1);
  });
});
