import { Module } from '@nestjs/common';
import { NotificationModule } from '../notification/notification.module';
import { NewsModule } from '../news/news.module';
import { TaxHistoryModule } from '../tax-history/tax-history.module';
import { LeagueController } from './league.controller';
import { LeagueService } from './league.service';

@Module({
  // TaxHistoryModule: rollover records a Tax Day the deadline job missed.
  // NewsModule: V7 — the activity log posts commissioner actions to News.
  imports: [NotificationModule, TaxHistoryModule, NewsModule],
  controllers: [LeagueController],
  providers: [LeagueService],
  exports: [LeagueService],
})
export class LeagueModule {}
