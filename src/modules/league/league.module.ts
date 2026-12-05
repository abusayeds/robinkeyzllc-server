import { Module } from '@nestjs/common';
import { NotificationModule } from '../notification/notification.module';
import { TaxHistoryModule } from '../tax-history/tax-history.module';
import { LeagueController } from './league.controller';
import { LeagueService } from './league.service';

@Module({
  // TaxHistoryModule: rollover records a Tax Day the deadline job missed.
  imports: [NotificationModule, TaxHistoryModule],
  controllers: [LeagueController],
  providers: [LeagueService],
  exports: [LeagueService],
})
export class LeagueModule {}
