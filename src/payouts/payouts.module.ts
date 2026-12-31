import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { FirepayModule } from '../firepay/firepay.module';
import { WalletModule } from '../wallet/wallet.module';
import { PayoutsController } from './payouts.controller';
import { PayoutsService } from './payouts.service';

/** Player picks wallet + Cash Out / Send Money; admin picks the paying gateway. */
@Module({
  imports: [AuthModule, WalletModule, FirepayModule],
  controllers: [PayoutsController],
  providers: [PayoutsService],
})
export class PayoutsModule {}
