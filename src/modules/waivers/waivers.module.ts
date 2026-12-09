import { Module } from '@nestjs/common';
import { FreeAgencyModule } from '../free-agency/free-agency.module';
import { NewsModule } from '../news/news.module';
import { NotificationModule } from '../notification/notification.module';
import { ScoringModule } from '../scoring/scoring.module';
import { WaiversController } from './waivers.controller';
import { WaiversService } from './waivers.service';

@Module({
  imports: [FreeAgencyModule, NewsModule, NotificationModule, ScoringModule],
  controllers: [WaiversController],
  providers: [WaiversService],
  exports: [WaiversService],
})
export class WaiversModule {}
