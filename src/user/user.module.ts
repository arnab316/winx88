import { PromotionModule } from 'src/promotion/promotion.module';
import { Module, forwardRef } from '@nestjs/common';
import { UserService } from './user.service';
import { UserController } from './user.controller';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { AuthModule } from 'src/auth/auth.module';
import { LaafficService } from 'src/laaffic/laaffic.service';

@Module({
  imports: [AuthModule, forwardRef(() => PromotionModule)],
  controllers: [UserController],
  providers: [UserService, JwtAuthGuard, LaafficService],
  exports: [JwtAuthGuard, UserService],

})
export class UserModule {}
