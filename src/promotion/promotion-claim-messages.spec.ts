import { assertFrequencyAndCooldown, humaniseWait } from './promotion-eligibility.helpers';
import { PromotionEngineService } from './promotion-engine.service';
import { WalletService } from '../wallet/wallet.service';

const HOUR = 3_600_000;
const claimed = (n: number, agoMs: number) =>
  ({ query: async () => [{ n, last_claimed_at: new Date(Date.now() - agoMs) }] }) as any;
const refusal = async (promo: any, qr: any) => {
  try {
    await assertFrequencyAndCooldown(qr, 1, promo);
  } catch (e: any) {
    return e.getResponse();
  }
  return null;
};

describe('promotion "not yet" messages', () => {
  it('rounds the wait up and never says zero', () => {
    expect(humaniseWait(1)).toBe('1 minute');
    expect(humaniseWait(61 * 60_000)).toBe('2 hours');
    expect(humaniseWait(25 * HOUR)).toBe('25 hours');
    expect(humaniseWait(49 * HOUR)).toBe('3 days');
  });

  it('says when a daily promotion comes back', async () => {
    const r = await refusal(
      { id: 1, frequency: 'RECURRING_DAILY', max_uses_per_user: 9 },
      claimed(1, 20.5 * HOUR),
    );
    expect(r.code).toBe('PROMO_FREQUENCY');
    expect(r.message).toContain('again in 4 hours');
    expect(new Date(r.retryAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('marks a used-up promotion as a notice', async () => {
    const r = await refusal({ id: 1, frequency: 'ONE_TIME', max_uses_per_user: 1 }, claimed(1, HOUR));
    expect(r).toMatchObject({
      code: 'PROMO_MAX_USES',
      message: 'You have already claimed this promotion.',
    });
  });
});

describe('a notification problem never undoes the bonus', () => {
  it('rolls back to its own savepoint and carries on', async () => {
    const sql: string[] = [];
    const svc = Object.create(PromotionEngineService.prototype) as any;
    svc.logger = { warn: jest.fn() };
    svc.notifications = { enqueue: jest.fn(async () => undefined) };
    const qr = {
      query: jest.fn(async (q: string) => {
        sql.push(q);
        // What Postgres does when the swallowed insert failed.
        if (q.startsWith('RELEASE')) throw new Error('current transaction is aborted');
      }),
    };
    await svc.notifyClaim(qr, 'PROMOTION_CLAIMED', {
      claimId: 4, userId: 1, promotion: { id: 2, title: 'T' }, bonusAmount: 5, rolloverTarget: 10,
    });
    expect(sql.at(-1)).toBe('ROLLBACK TO SAVEPOINT promo_notify');
  });
});

describe('deposit approval when the attached promotion has died', () => {
  const approve = async (apply: () => Promise<any>) => {
    const sql: string[] = [];
    const svc = Object.create(WalletService.prototype) as any;
    const qr = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (q: string) => {
        sql.push(q);
        if (q.includes('FROM deposits WHERE id')) {
          return [{ id: 5, user_id: 9, amount: '500', status: 'PENDING', promotion_id: 3 }];
        }
        return q.includes('COUNT(*)') ? [{ c: 1 }] : [];
      }),
    };
    svc.logger = { warn: jest.fn() };
    svc.dataSource = { createQueryRunner: () => qr };
    svc.getWalletForUpdate = async () => ({ id: 1, balance: '0', bonus_balance: '0', locked_balance: '0' });
    svc.financialLedger = { write: jest.fn() };
    svc.coinService = { awardForDeposit: jest.fn() };
    svc.referralEngine = { onDeposit: jest.fn() };
    svc.metaCapi = { enqueue: jest.fn() };
    svc.walletGateway = { pushBalanceUpdate: jest.fn() };
    svc.promotionEngine = { apply };
    svc.turnoverService = { createFromDeposit: jest.fn() };
    const res = await svc.decideDeposit({ depositId: 5, adminId: null, action: 'APPROVE' });
    return { svc, sql, res };
  };

  it('still credits, and asks for the normal 1x wagering', async () => {
    const { svc, sql, res } = await approve(async () => { throw new Error('Promotion has expired'); });
    expect(res.newBalance).toBe(500);
    expect(res.promotion).toMatchObject({ skipped: true });
    expect(sql).toContain('ROLLBACK TO SAVEPOINT deposit_promo');
    expect(svc.turnoverService.createFromDeposit).toHaveBeenCalledWith(expect.anything(), 9, 5, 500, null);
  });

  it('adds no second requirement when the promotion worked', async () => {
    const { svc } = await approve(async () => ({ claimId: 1 }));
    expect(svc.turnoverService.createFromDeposit).not.toHaveBeenCalled();
  });
});
