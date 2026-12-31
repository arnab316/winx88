import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { WalletModule } from '../wallet/wallet.module';
import { FirepayClient } from './firepay.client';
import { FirepayController } from './firepay.controller';
import { FirepayService } from './firepay.service';

/**
 * FIREPAY Gateway (Bangladesh) — automated mobile-wallet DEPOSITS.
 *
 *   - AuthModule   → JwtService, for the guard on /firepay/deposit
 *   - WalletModule → WalletService, so a FirePay deposit takes the exact
 *                    same credit path as an admin-approved manual one
 *                    (balance, ledger, coins, promotion, turnover, referral)
 *
 * ConfigService is global.
 *
 * Runs ALONGSIDE the manual agent deposit flow rather than replacing it: if
 * FirePay has an outage, players can still deposit by sending to an agent
 * and uploading a slip.
 */
@Module({
  imports: [AuthModule, WalletModule],
  controllers: [FirepayController],
  providers: [FirepayService, FirepayClient],
  exports: [FirepayService],
})
export class FirepayModule {}
