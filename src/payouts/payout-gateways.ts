import { FirepayService } from '../firepay/firepay.service';
import { WalletService } from '../wallet/wallet.service';
import type { PayoutType } from './payout-types';

/** The facts about one withdrawal that a gateway needs to decide and pay. */
export interface PayoutWithdrawal {
  id: number;
  status: string;
  gatewayName: string | null;
  payoutType: PayoutType | null;
}

export interface PayoutAvailability {
  ok: boolean;
  /** Why not, when ok is false. Shown to the admin. */
  reason?: string;
}

/**
 * One way an admin can pay a withdrawal.
 *
 * To add a gateway later: write a class like the two below and add it to
 * PayoutsService.gateways. The player side does not change: players only
 * choose wallet + Cash Out / Send Money.
 */
export interface PayoutGateway {
  /** Stable id, saved nowhere but sent by the admin page. */
  id: string;
  label: string;
  /** One line for the admin, e.g. "Sends through FirePay". */
  hint: string;
  availability(w: PayoutWithdrawal): Promise<PayoutAvailability>;
  pay(w: PayoutWithdrawal, adminId: number | null, input: { trxId?: string }): Promise<unknown>;
}

/** The admin paid it by hand (bKash app, agent, bank) and approves it here. */
export class ManualPayoutGateway implements PayoutGateway {
  id = 'MANUAL';
  label = 'Manual payment';
  hint = 'You pay the player yourself, then approve here';

  constructor(private readonly wallet: WalletService) {}

  async availability(): Promise<PayoutAvailability> {
    return { ok: true };
  }

  pay(w: PayoutWithdrawal, adminId: number | null, input: { trxId?: string }) {
    return this.wallet.decideWithdrawal({
      withdrawalId: w.id,
      adminId: adminId as number,
      action: 'APPROVE',
      payoutTrxId: input.trxId,
    });
  }
}

/** Sent to FirePay. Becomes PROCESSING until FirePay confirms. */
export class FirepayPayoutGateway implements PayoutGateway {
  id = 'FIREPAY';
  label = 'FirePay';
  hint = 'Sends the money through FirePay automatically';

  constructor(private readonly firepay: FirepayService) {}

  availability(w: PayoutWithdrawal): Promise<PayoutAvailability> {
    return this.firepay.payoutAvailability(w.gatewayName);
  }

  pay(w: PayoutWithdrawal, adminId: number | null) {
    return this.firepay.sendWithdrawal(w.id, adminId);
  }
}
