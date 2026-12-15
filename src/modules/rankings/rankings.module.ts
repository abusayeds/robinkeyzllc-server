import { Module } from '@nestjs/common';
import { NbaModule } from '../nba/nba.module';
import { PlayerModule } from '../player/player.module';
import { AvoraRankingsService } from './avora-rankings.service';
import { AvoraRankSource, CsvRankSource, RankSource } from './rank-source';
import { RankingsController } from './rankings.controller';
import { HonorsController } from './honors.controller';
import { HonorsService } from './honors.service';
import { RankingsJobsService } from './rankings-jobs.service';
import { RankingsService } from './rankings.service';

@Module({
  imports: [PlayerModule, NbaModule],
  controllers: [RankingsController, HonorsController],
  // The source is bound here and nowhere else. V6: Avora's own rankings,
  // falling back to the CSV imports until the first nightly run.
  providers: [
    RankingsService,
    AvoraRankingsService,
    HonorsService,
    RankingsJobsService,
    CsvRankSource,
    { provide: RankSource, useClass: AvoraRankSource },
  ],
  exports: [RankingsService, AvoraRankingsService, HonorsService],
})
export class RankingsModule {}
