import { Module } from '@nestjs/common';
import { NotificationModule } from '../notification/notification.module';
import { NewsModule } from '../news/news.module';
import { TaxHistoryModule } from '../tax-history/tax-history.module';
import { DraftModule } from '../draft/draft.module';
import { HistoryModule } from '../history/history.module';
import { LeagueController } from './league.controller';
import { LeagueService } from './league.service';
import { RolloverService } from './rollover.service';

@Module({
  // TaxHistoryModule: rollover records a Tax Day the deadline job missed.
  // NewsModule: V7 — the activity log posts commissioner actions to News.
  // DraftModule: V8 item 3 — the rollover adds the new future pick year.
  // HistoryModule: V8 item 4 — the season-end snapshot before rollover.
  imports: [
    NotificationModule,
    TaxHistoryModule,
    NewsModule,
    DraftModule,
    HistoryModule,
  ],
  controllers: [LeagueController],
  providers: [LeagueService, RolloverService],
  exports: [LeagueService, RolloverService],
})
export class LeagueModule {}
