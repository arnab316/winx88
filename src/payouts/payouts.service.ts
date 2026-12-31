import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import { FirepayService } from '../firepay/firepay.service';
import { WalletService } from '../wallet/wallet.service';
import {
  FirepayPayoutGateway,
  ManualPayoutGateway,
  type PayoutGateway,
  type PayoutWithdrawal,
} from './payout-gateways';
import {
  ensurePayoutTypeSchema,
  readPayoutTypes,
  setPayoutType,
  type PayoutType,
} from './payout-types';

/**
 * Withdrawal payouts, split in two:
 *   - the PLAYER chooses wallet + Cash Out / Send Money;
 *   - the ADMIN chooses which gateway pays it (manual, FirePay, later others).
 */
@Injectable()
export class PayoutsService implements OnModuleInit {
  private readonly logger = new Logger(PayoutsService.name);
  readonly gateways: PayoutGateway[];

  constructor(
    private readonly dataSource: DataSource,
    wallet: WalletService,
    firepay: FirepayService,
  ) {
    // Order = order in the admin's list. Add new gateways here.
    this.gateways = [new ManualPayoutGateway(wallet), new FirepayPayoutGateway(firepay)];
  }

  async onModuleInit() {
    await ensurePayoutTypeSchema(this.dataSource).catch((e) =>
      this.logger.error(
        `[payouts] could not ensure payout type schema: ${e?.message} — run npm run migration:run`,
      ),
    );
  }

  types() {
    return readPayoutTypes(this.dataSource);
  }

  setType(wallet: string, type: string, enabled: boolean, adminId: number | null) {
    return setPayoutType(this.dataSource, wallet, type, enabled, adminId);
  }

  private async load(withdrawalId: number): Promise<PayoutWithdrawal> {
    const [row] = await this.dataSource.query(
      `SELECT w.id, w.status, w.payout_type, g.name AS gateway_name
         FROM withdrawals w
         LEFT JOIN payment_gateways g ON g.id = w.gateway_id
        WHERE w.id = $1`,
      [withdrawalId],
    );
    if (!row) throw new NotFoundException('Withdrawal not found');
    return {
      id: Number(row.id),
      status: String(row.status),
      gatewayName: row.gateway_name ?? null,
      payoutType: (row.payout_type as PayoutType) ?? null,
    };
  }

  /** Every gateway, with whether it can pay THIS withdrawal right now. */
  async options(withdrawalId: number) {
    const w = await this.load(withdrawalId);
    const list: Array<{ id: string; label: string; hint: string; ok: boolean; reason?: string }> = [];
    for (const g of this.gateways) {
      const a = await g.availability(w).catch((e: any) => ({
        ok: false,
        reason: e?.message ?? 'Unavailable',
      }));
      list.push({ id: g.id, label: g.label, hint: g.hint, ok: a.ok, reason: a.reason });
    }
    return { withdrawalId: w.id, status: w.status, payoutType: w.payoutType, gateways: list };
  }

  /** The admin pays a PENDING withdrawal through the gateway they chose. */
  async pay(
    withdrawalId: number,
    gatewayId: string,
    adminId: number | null,
    input: { trxId?: string },
  ) {
    const g = this.gateways.find((x) => x.id === String(gatewayId || '').toUpperCase());
    if (!g) {
      throw new BadRequestException(
        `gateway must be one of: ${this.gateways.map((x) => x.id).join(', ')}`,
      );
    }
    const w = await this.load(withdrawalId);
    if (w.status !== 'PENDING') {
      throw new BadRequestException(`Withdrawal is already ${w.status}`);
    }
    const a = await g.availability(w);
    if (!a.ok) throw new BadRequestException(a.reason || `${g.label} cannot pay this withdrawal`);
    // The gateway re-checks status under a row lock, so two admins clicking
    // together still pay once.
    const result = await g.pay(w, adminId, input);
    return { gateway: g.id, result };
  }
}
