import { BadRequestException } from '@nestjs/common';
import { WalletService } from './wallet.service';

/**
 * A payout sent to a provider sits in PROCESSING with the player's money
 * locked. Only the provider's verified answer (or an admin resolving it) may
 * release or refund that lock, and a plain admin APPROVE/REJECT must not
 * touch it (that would pay the player twice).
 */
describe('WalletService — provider payout settlement', () => {
  const svc = Object.create(WalletService.prototype) as any;

  const wire = (status: string) => {
    const updates: Array<{ sql: string; params: any[] }> = [];
    const ledger: any[] = [];
    const qr = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      query: jest.fn(async (sql: string, params: any[] = []) => {
        const s = sql.replace(/\s+/g, ' ');
        if (s.includes('FROM withdrawals WHERE id = $1')) {
          return [{ id: 5, user_id: 9, amount: '1000', status }];
        }
        if (s.startsWith('UPDATE')) updates.push({ sql: s, params });
        return [];
      }),
    };
    svc.dataSource = { createQueryRunner: () => qr };
    svc.getWalletForUpdate = jest.fn(async () => ({
      id: 3, balance: '200', bonus_balance: '0', locked_balance: '1000',
    }));
    svc.financialLedger = { write: jest.fn(async (e: any) => ledger.push(e)) };
    svc.turnoverService = { resetAllActive: jest.fn(async () => undefined) };
    svc.walletGateway = { pushBalanceUpdate: jest.fn(async () => undefined) };
    return { qr, updates, ledger };
  };

  it('PAID releases the lock, counts it withdrawn, and keeps the sending admin', async () => {
    const { qr, updates, ledger } = wire('PROCESSING');
    await svc.settleProviderWithdrawal({
      withdrawalId: 5, outcome: 'PAID', providerStatus: 'approved', providerTrxId: 'TRX1',
    });

    const wallet = updates.find((u) => u.sql.includes('UPDATE wallets'))!;
    expect(wallet.params).toEqual([0, 1000, 3]); // locked 1000 → 0, withdrawn +1000
    const wd = updates.find((u) => u.sql.includes("SET status = 'APPROVED'"))!;
    expect(wd.sql).toContain('COALESCE($1, approved_by_admin_id)');
    expect(wd.params[0]).toBeNull();
    expect(ledger[0]).toMatchObject({
      entryType: 'WITHDRAWAL_APPROVED', createdByType: 'SYSTEM',
    });
    expect(svc.turnoverService.resetAllActive).toHaveBeenCalled();
    expect(qr.commitTransaction).toHaveBeenCalled();
  });

  it('FAILED refunds the locked amount back to balance', async () => {
    const { updates, ledger } = wire('PROCESSING');
    const res = await svc.settleProviderWithdrawal({
      withdrawalId: 5, outcome: 'FAILED', reason: 'Payout rejected.',
    });

    const wallet = updates.find((u) => u.sql.includes('UPDATE wallets'))!;
    expect(wallet.params).toEqual([1200, 0, 3]); // balance 200 + 1000, locked 0
    expect(ledger[0]).toMatchObject({ entryType: 'WITHDRAWAL_REJECTED', createdByType: 'SYSTEM' });
    expect(res.newBalance).toBe(1200);
    expect(svc.turnoverService.resetAllActive).not.toHaveBeenCalled();
  });

  it('records the admin when one resolves it', async () => {
    const { ledger } = wire('PROCESSING');
    await svc.settleProviderWithdrawal({ withdrawalId: 5, outcome: 'PAID', adminId: 7 });
    expect(ledger[0]).toMatchObject({ createdByType: 'ADMIN', createdById: 7 });
  });

  it('refuses to settle a withdrawal that is still PENDING', async () => {
    const { qr, updates } = wire('PENDING');
    await expect(
      svc.settleProviderWithdrawal({ withdrawalId: 5, outcome: 'PAID' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(updates).toHaveLength(0);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
  });

  it('refuses a second settlement of an already-APPROVED payout', async () => {
    const { updates } = wire('APPROVED');
    await expect(
      svc.settleProviderWithdrawal({ withdrawalId: 5, outcome: 'FAILED' }),
    ).rejects.toThrow(/already APPROVED/);
    expect(updates).toHaveLength(0);
  });

  it('a normal admin decision cannot touch a PROCESSING payout', async () => {
    const { updates } = wire('PROCESSING');
    await expect(
      svc.decideWithdrawal({ withdrawalId: 5, adminId: 1, action: 'REJECT', rejectionReason: 'x' }),
    ).rejects.toThrow(/already PROCESSING/);
    expect(updates).toHaveLength(0);
  });
});
