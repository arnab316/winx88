import { BadRequestException } from '@nestjs/common';
import { FirepayService } from './firepay.service';

function make(rows: Array<{ wallet: string; enabled: boolean }>) {
  const queries: string[] = [];
  const dataSource: any = {
    query: jest.fn(async (sql: string) => {
      queries.push(sql);
      return sql.includes('SELECT wallet, enabled') ? rows : [];
    }),
  };
  const client: any = { configured: true };
  const svc = new FirepayService(dataSource, {} as any, client, {} as any);
  return { svc, queries };
}

describe('Instant Pay wallet switch', () => {
  it('treats wallets without a row as ON', async () => {
    const { svc } = make([]);
    expect(await svc.walletSettings()).toEqual({
      bkash: true, nagad: true, rocket: true, upay: true,
    });
  });

  it('reports a wallet switched off', async () => {
    const { svc } = make([{ wallet: 'nagad', enabled: false }]);
    const w = await svc.walletSettings();
    expect(w.nagad).toBe(false);
    expect(w.bkash).toBe(true);
  });

  it('offers the player nothing until an API key is set', async () => {
    const { svc } = make([]);
    expect((await svc.playerWallets()).bkash).toBe(true);
    (svc as any).client.configured = false;
    expect(Object.values(await svc.playerWallets()).some(Boolean)).toBe(false);
  });

  it('refuses a new deposit on a switched-off wallet', async () => {
    const { svc, queries } = make([{ wallet: 'upay', enabled: false }]);
    await expect(
      svc.initiateDeposit({ userId: 1, amount: 500, wallet: 'upay' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(queries.some((q) => q.includes('payment_gateways'))).toBe(false);
  });

  it('rejects an unknown wallet name when switching', async () => {
    const { svc } = make([]);
    await expect(svc.setWalletEnabled('paypal', false, 1)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
