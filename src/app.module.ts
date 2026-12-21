import { Module, NestModule, MiddlewareConsumer } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { HttpLoggerMiddleware } from './common/middleware/http-logger.middleware';
import { PrismaModule } from './prisma/prisma.module';
import { AppController } from './app.controller';
import { usersModule } from './modules/user/user.module';
import { managementModel } from './modules/management/management.model';
import { authModule } from './modules/auth/auth.module';
import { SeedModule } from './seed/seed.module';
import { OtpModule } from './common/otp/otp.module';
import { UploadModule } from './modules/upload/upload.module';
import { LeagueModule } from './modules/league/league.module';
import { TeamModule } from './modules/team/team.module';
import { InviteModule } from './modules/invite/invite.module';
import { NotificationModule } from './modules/notification/notification.module';
import { PlayerModule } from './modules/player/player.module';
import { ImportModule } from './modules/import/import.module';
import { RosterModule } from './modules/roster/roster.module';
import { SalaryModule } from './modules/salary/salary.module';
import { FreeAgencyModule } from './modules/free-agency/free-agency.module';
import { OverviewModule } from './modules/overview/overview.module';
import { NbaModule } from './modules/nba/nba.module';
import { TradeModule } from './modules/trade/trade.module';
import { CapModule } from './modules/cap/cap.module';
import { DraftModule } from './modules/draft/draft.module';
import { DpeModule } from './modules/dpe/dpe.module';
import { ContractActionsModule } from './modules/contract-actions/contract-actions.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { ScoringModule } from './modules/scoring/scoring.module';
import { TransactionsModule } from './modules/transactions/transactions.module';
import { PlatformModule } from './modules/platform/platform.module';
import { NewsModule } from './modules/news/news.module';
import { TaxHistoryModule } from './modules/tax-history/tax-history.module';
import { WaiversModule } from './modules/waivers/waivers.module';
import { RankingsModule } from './modules/rankings/rankings.module';
import { DynamicFaModule } from './modules/dynamic-fa/dynamic-fa.module';
import { SupportModule } from './modules/support/support.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    // Drives the nightly NBA pull and the week settlement that follows it.
    ScheduleModule.forRoot(),
    PrismaModule,
    CapModule,
    OtpModule,
    usersModule,
    managementModel,
    authModule,
    SeedModule,
    UploadModule,
    LeagueModule,
    TeamModule,
    InviteModule,
    NotificationModule,
    PlayerModule,
    ImportModule,
    RosterModule,
    SalaryModule,
    FreeAgencyModule,
    OverviewModule,
    NbaModule,
    TradeModule,
    DraftModule,
    DpeModule,
    ContractActionsModule,
    DashboardModule,
    ScoringModule,
    TransactionsModule,
    PlatformModule,
    NewsModule,
    TaxHistoryModule,
    WaiversModule,
    RankingsModule,
    DynamicFaModule,
    SupportModule,
  ],
  controllers: [AppController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(HttpLoggerMiddleware).exclude().forRoutes('*');
  }
}
