import { Module } from '@nestjs/common';
import { NewsModule } from '../news/news.module';
import { ScheduleController, StandingsController } from './scoring.controller';
import { MatchupService } from './matchup.service';
import { ScheduleService } from './schedule.service';
import { SettleService } from './settle.service';
import { StandingsService } from './standings.service';

@Module({
  // NewsModule: V8 item 4 — a commissioner record edit is logged.
  imports: [NewsModule],
  controllers: [StandingsController, ScheduleController],
  providers: [ScheduleService, SettleService, StandingsService, MatchupService],
  exports: [ScheduleService, SettleService, StandingsService, MatchupService],
})
export class ScoringModule {}
