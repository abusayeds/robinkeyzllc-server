import { Module } from '@nestjs/common';
import { NewsModule } from '../news/news.module';
import { NotificationModule } from '../notification/notification.module';
import { RankingsModule } from '../rankings/rankings.module';
import { ScoringModule } from '../scoring/scoring.module';
import { TradeModule } from '../trade/trade.module';
import { DfaContextService } from './dfa-context.service';
import { DfaDecisionsService } from './dfa-decisions.service';
import { DfaExtensionsService } from './dfa-extensions.service';
import { DfaJobsService } from './dfa-jobs.service';
import { DfaLeaksService } from './dfa-leaks.service';
import { DfaMarketService } from './dfa-market.service';
import { DfaNotifyService } from './dfa-notify.service';
import { DfaOffersService } from './dfa-offers.service';
import { DfaSigningService } from './dfa-signing.service';
import { DfaStrengthService } from './dfa-strength.service';
import { DfaTradesService } from './dfa-trades.service';
import { DfaViewsService } from './dfa-views.service';
import { DynamicFaController } from './dynamic-fa.controller';

// Dynamic Free Agency: the AI player agent, offers, decisions, signings,
// extensions and sign-and-trades. Cap, DPE and contract actions are global.
@Module({
  imports: [
    NewsModule,
    NotificationModule,
    RankingsModule,
    ScoringModule,
    TradeModule,
  ],
  controllers: [DynamicFaController],
  providers: [
    DfaContextService,
    DfaMarketService,
    DfaStrengthService,
    DfaNotifyService,
    DfaOffersService,
    DfaSigningService,
    DfaDecisionsService,
    DfaLeaksService,
    DfaExtensionsService,
    DfaTradesService,
    DfaViewsService,
    DfaJobsService,
  ],
  exports: [DfaContextService, DfaMarketService, DfaOffersService],
})
export class DynamicFaModule {}
