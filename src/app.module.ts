import { ScheduleModule } from '@nestjs/schedule';
import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { LoggerModule } from './logger/logger.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WalletModule } from './wallet/wallet.module';
import { UserModule } from './user/user.module';
import { GameModule } from './game/game.module';
import { GameHistoryModule } from './game-history/game-history.module';
import { TwilioModule } from './twilio/twilio.module';
import { CoinsModule } from './coins/coins.module';
import { AffiliateModule } from './affiliate/affiliate.module';
import { ReferralModule } from './referral/referral.module';
import { ContactsModule } from './contacts/contacts.module';
import { ReferralEngineModule } from './referral/referral-engine.module';
import { OtpCleanupService } from './auth/otpcleanup';
import { AgentsModule } from './agents/agents.module';
import { LedgerModule } from './ledger/ledger.module';
import { VipModule } from './vip/vip.module';
import { TurnoverModule } from './turnover/turnover.module';
import { MemberGroupModule } from './member-group/member-group.module';
import { PromotionModule } from './promotion/promotion.module';
import { PromotionCmsModule } from './promotion-cms/promotion-cms.module';
import { JackpotModule } from './jackpot/jackpot.module';
import { AdminModule } from './admin/admin.module';
import { HeroBannerModule } from './hero-banner/hero-banner.module';
import { PalaceCasinoModule } from './palace-casino/palace-casino.module';
import { OroplayModule } from './oroplay/oroplay.module';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { TicketModule } from './ticket/ticket.module';
import { VerificationModule } from './verification/verification.module';
import { LaafficModule } from './laaffic/laaffic.module';
import { PromotionStatsModule } from './promotion-stats/promotion-stats.module';
import { ReportsModule } from './reports/reports.module';
import { AnnouncementModule } from './announcement/announcement.module';
import { SportsModule } from './sports/sports.module';
import { CatalogModule } from './catalog/catalog.module';
import { RbacModule } from './rbac/rbac.module';
import { ChannelsModule } from './channels/channels.module';
import { MetaModule } from './meta/meta.module';
import { NexusModule } from './nexus/nexus.module';
import { GameLibraryModule } from './game-library/game-library.module';
import { HomeShortcutsModule } from './home-shortcuts/home-shortcuts.module';
import { PromoBannersModule } from './promo-banners/promo-banners.module';
import { GameContentModule } from './game-content/game-content.module';
import { SpinModule } from './spin/spin.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { NotificationModule } from './notification/notification.module';
import { AdminActivityModule } from './admin-activity/admin-activity.module';
import { GameCategoriesModule } from './game-categories/game-categories.module';
import { AiSupportModule } from './ai-support/ai-support.module';
import { GameRailsModule } from './game-rails/game-rails.module';
import { FirepayModule } from './firepay/firepay.module';
import { PayoutsModule } from './payouts/payouts.module';
@Module({
  imports: [
    ServeStaticModule.forRoot({
  rootPath: join(process.cwd(), 'public'),
  serveRoot: '/',
  serveStaticOptions: { index: false, dotfiles: 'deny' },
}),
     ScheduleModule.forRoot(),
    ConfigModule.forRoot({ isGlobal: true }),
    LoggerModule,
    TerminusModule,
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres',
        host: configService.get<string>('DB_HOST')!,
        port: configService.get<number>('DB_PORT')!,
        username: configService.get<string>('DB_USER')!,
        password: configService.get<string>('DB_PASS')!,
        database: configService.get<string>('DB_NAME')!,
        autoLoadEntities: true,
        synchronize: true, // dev only
      }),
    }),
    AuthModule,
    WalletModule,
    UserModule,
    GameModule,
    GameHistoryModule,
    TwilioModule,
    CoinsModule,
    AffiliateModule,
    ReferralModule,
    ContactsModule,
    ReferralEngineModule,
    AgentsModule,
    LedgerModule,
    VipModule,
    TurnoverModule,
    MemberGroupModule,
    PromotionModule,
    PromotionCmsModule,
    JackpotModule,
    AdminModule,
    HeroBannerModule,
  PalaceCasinoModule,
  OroplayModule,
  TicketModule,
  VerificationModule,
  LaafficModule,
  PromotionStatsModule,
  ReportsModule,
  AnnouncementModule,
  SportsModule,
  CatalogModule,
  RbacModule,
  ChannelsModule,
  MetaModule,
  NexusModule,
  GameLibraryModule,
  HomeShortcutsModule,
  PromoBannersModule,
  GameContentModule,
  SpinModule,
  DashboardModule,
  NotificationModule,
  // Registers a GLOBAL interceptor, so every admin write anywhere in the app
  // lands in the Track log — including endpoints added after this.
  AdminActivityModule,
  GameCategoriesModule,
  AiSupportModule,
  GameRailsModule,
  FirepayModule,
  PayoutsModule,
  ],
  controllers: [AppController],
  providers: [AppService, OtpCleanupService],
})
export class AppModule {}
