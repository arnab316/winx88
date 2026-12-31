import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';

import { AdminGuard } from '../common/guards/admin.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { PayoutsService } from './payouts.service';

/**
 *   GET  /payouts/types                              player: which wallet + type is on
 *   GET  /payouts/admin/types                        admin: same
 *   PUT  /payouts/admin/types/:wallet/:type          admin: { enabled }
 *   GET  /payouts/admin/withdrawals/:id/options      admin: gateways that can pay it
 *   POST /payouts/admin/withdrawals/:id/pay          admin: { gateway, trxId? }
 */
@Controller('payouts')
export class PayoutsController {
  constructor(private readonly payouts: PayoutsService) {}

  @UseGuards(JwtAuthGuard)
  @Get('types')
  async types() {
    return { wallets: await this.payouts.types() };
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'view')
  @Get('admin/types')
  async adminTypes() {
    return { wallets: await this.payouts.types() };
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'edit')
  @Put('admin/types/:wallet/:type')
  async setType(
    @Param('wallet') wallet: string,
    @Param('type') type: string,
    @Body() body: { enabled?: unknown },
    @Req() req: any,
  ) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false');
    }
    const wallets = await this.payouts.setType(
      wallet,
      type,
      body.enabled,
      Number(req.user?.sub) || null,
    );
    return { wallets };
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('withdraw', 'approved')
  @Get('admin/withdrawals/:id/options')
  options(@Param('id', ParseIntPipe) id: number) {
    return this.payouts.options(id);
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('withdraw', 'approved')
  @Post('admin/withdrawals/:id/pay')
  pay(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { gateway?: string; trxId?: string },
    @Req() req: any,
  ) {
    if (!body?.gateway || typeof body.gateway !== 'string') {
      throw new BadRequestException('gateway is required');
    }
    return this.payouts.pay(id, body.gateway, Number(req.user?.sub) || null, {
      trxId: typeof body.trxId === 'string' ? body.trxId : undefined,
    });
  }
}
