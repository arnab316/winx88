import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';

import { ActiveAccountGuard } from '../common/guards/active-account.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { parsePayoutType } from '../payouts/payout-types';
import { FIREPAY_WALLETS } from './firepay.client';
import { FirepayService } from './firepay.service';

/**
 * FirePay — instant mobile-wallet deposits.
 *
 *   POST /firepay/deposit            player — returns the payment page URL
 *   GET  /firepay/deposit/:orderId   player — status, for the return page
 *   POST /firepay/deposit/callback   FirePay — unauthenticated, see below
 *   POST /firepay/admin/reconcile    admin  — settle stuck pending deposits
 *   GET  /firepay/methods            player — which wallets are switched on
 *   GET  /firepay/admin/methods      admin  — same, for the on/off cards
 *   PUT  /firepay/admin/methods/:wallet  admin — { enabled: boolean }
 *
 * Payouts (withdrawals), all admin:
 *   GET  /firepay/admin/withdraw-methods         per-wallet switches (default OFF)
 *   PUT  /firepay/admin/withdraw-methods         { enabled } all wallets
 *   PUT  /firepay/admin/withdraw-methods/:wallet { enabled }
 *   POST /firepay/admin/withdrawals/:id/send     send a PENDING withdrawal to FirePay
 *   POST /firepay/admin/withdrawals/:id/resolve  { action: MARK_PAID | REFUND, note }
 *   POST /firepay/admin/withdrawals/reconcile    re-check Processing payouts now
 */
@Controller('firepay')
export class FirepayController {
  private readonly logger = new Logger(FirepayController.name);

  constructor(private readonly firepay: FirepayService) {}

  @UseGuards(JwtAuthGuard, ActiveAccountGuard)
  @Post('deposit')
  async initiate(@Req() req: any, @Body() body: any) {
    const amount = Number(body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('amount must be a positive number');
    }
    if (!body?.wallet) {
      throw new BadRequestException(
        `wallet is required (${FIREPAY_WALLETS.join(' | ')})`,
      );
    }
    return this.firepay.initiateDeposit({
      userId: req.user.sub,
      amount,
      wallet: body.wallet,
      promotionId: body.promotionId ? Number(body.promotionId) : undefined,
      returnUrl: body.returnUrl,
    });
  }

  /**
   * Status of one of the caller's own deposits.
   *
   * Declared before the callback route so the literal `callback` segment is
   * never captured as an `:orderId`.
   */
  @UseGuards(JwtAuthGuard)
  @Get('deposit/:orderId')
  status(@Req() req: any, @Param('orderId') orderId: string) {
    return this.firepay.depositStatusForPlayer(req.user.sub, orderId);
  }

  /**
   * FirePay's webhook. Deliberately public, and deliberately not trusted.
   *
   * FirePay does not sign its webhooks — no HMAC, no secret, no signature
   * header exists in their specification — so there is nothing to verify
   * against and no guard that could tell a real call from a forged one.
   *
   * Rather than pretend otherwise, the handler treats the body as a hint
   * about WHICH deposit to re-check, and gets the actual status from an
   * authenticated GET /v1/deposits/:id. A forged POST therefore causes one
   * outbound API call and no movement of money.
   *
   * Always answers 200: FirePay retries up to three times on anything else,
   * and a retry cannot help with a payload we have already refused.
   */
  @Post('deposit/callback')
  @HttpCode(200)
  async callback(@Req() req: any, @Body() body: any) {
    this.logger.log(
      `[firepay/callback] event=${body?.event ?? '?'} ` +
        `order=${body?.data?.external_order_id ?? '?'} ip=${req.ip}`,
    );
    try {
      return await this.firepay.handleWebhook(body, req.ip);
    } catch (err: any) {
      // Never surface a 500 here. FirePay would retry three times and the
      // retries would fail the same way, while the reconciler settles it
      // properly a minute later.
      this.logger.error(
        '[firepay/callback] handler failed',
        `${err?.message} — left for the reconciler`,
      );
      return { received: true };
    }
  }

  @UseGuards(JwtAuthGuard)
  @Get('methods')
  async methods() {
    const wallets = await this.firepay.playerWallets();
    return { wallets, available: Object.values(wallets).some(Boolean) };
  }

  /** Player: request a withdrawal paid out through FirePay. */
  @UseGuards(JwtAuthGuard, ActiveAccountGuard)
  @Post('withdraw')
  playerWithdraw(@Req() req: any, @Body() body: any) {
    const amount = parseFloat(body?.amount);
    const gatewayId = parseInt(body?.gatewayId, 10);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('amount must be a positive number');
    }
    if (!Number.isFinite(gatewayId) || gatewayId <= 0) {
      throw new BadRequestException('gatewayId is required');
    }
    if (!body?.receiveNumber || typeof body.receiveNumber !== 'string') {
      throw new BadRequestException('receiveNumber is required');
    }
    return this.firepay.requestPlayerWithdrawal({
      userId: req.user.sub,
      gatewayId,
      amount,
      receiveNumber: body.receiveNumber,
      payoutType: parsePayoutType(body?.payoutType),
    });
  }

  /** Player: which wallets are paid out through FirePay (all OFF by default). */
  @UseGuards(JwtAuthGuard)
  @Get('withdraw-methods')
  async withdrawMethods() {
    return { wallets: await this.firepay.withdrawalSettings() };
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'view')
  @Get('admin/methods')
  async adminMethods() {
    return { wallets: await this.firepay.walletSettings() };
  }

  // The admin panel's single Instant Pay switch: all wallets at once.
  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'edit')
  @Put('admin/methods')
  async setAllMethods(@Body() body: { enabled?: unknown }, @Req() req: any) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false');
    }
    const wallets = await this.firepay.setAllEnabled(
      body.enabled,
      Number(req.user?.sub) || null,
    );
    return { wallets };
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'edit')
  @Put('admin/methods/:wallet')
  async setMethod(
    @Param('wallet') wallet: string,
    @Body() body: { enabled?: unknown },
    @Req() req: any,
  ) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false');
    }
    const wallets = await this.firepay.setWalletEnabled(
      wallet,
      body.enabled,
      Number(req.user?.sub) || null,
    );
    return { wallets };
  }

  // ── payouts ──────────────────────────────────────────────────────

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'view')
  @Get('admin/withdraw-methods')
  async adminWithdrawMethods() {
    return { wallets: await this.firepay.withdrawalSettings() };
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'edit')
  @Put('admin/withdraw-methods')
  async setAllWithdrawMethods(@Body() body: { enabled?: unknown }, @Req() req: any) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false');
    }
    const wallets = await this.firepay.setAllWithdrawalsEnabled(
      body.enabled,
      Number(req.user?.sub) || null,
    );
    return { wallets };
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('gateways', 'edit')
  @Put('admin/withdraw-methods/:wallet')
  async setWithdrawMethod(
    @Param('wallet') wallet: string,
    @Body() body: { enabled?: unknown },
    @Req() req: any,
  ) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false');
    }
    const wallets = await this.firepay.setWithdrawalEnabled(
      wallet,
      body.enabled,
      Number(req.user?.sub) || null,
    );
    return { wallets };
  }

  // Declared before ':id/…' so the literal `reconcile` is never read as an id.
  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('withdraw', 'approved')
  @Post('admin/withdrawals/reconcile')
  reconcileWithdrawals() {
    return this.firepay.reconcileWithdrawals();
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('withdraw', 'approved')
  @Post('admin/withdrawals/:id/send')
  sendWithdrawal(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.firepay.sendWithdrawal(id, Number(req.user?.sub) || null);
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('withdraw', 'approved')
  @Post('admin/withdrawals/:id/resolve')
  resolveWithdrawal(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { action?: string; note?: string },
    @Req() req: any,
  ) {
    if (body?.action !== 'MARK_PAID' && body?.action !== 'REFUND') {
      throw new BadRequestException("action must be 'MARK_PAID' or 'REFUND'");
    }
    return this.firepay.resolveWithdrawal(
      id,
      body.action,
      Number(req.user?.sub) || null,
      body.note,
    );
  }

  @UseGuards(AdminGuard, PermissionsGuard)
  @RequirePermissions('deposit', 'approved')
  @Post('admin/reconcile')
  reconcile(@Body() body: { olderThanMinutes?: number; limit?: number }) {
    return this.firepay.reconcilePending(body ?? {});
  }
}
