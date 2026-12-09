import { Module } from '@nestjs/common';
import { PlayerModule } from '../player/player.module';
import { CsvRankSource, RankSource } from './rank-source';
import { RankingsController } from './rankings.controller';
import { RankingsService } from './rankings.service';

@Module({
  imports: [PlayerModule],
  controllers: [RankingsController],
  // The source is bound here and nowhere else: replacing the CSV with AVORA's
  // own rankings is a change to this line.
  providers: [
    RankingsService,
    { provide: RankSource, useClass: CsvRankSource },
  ],
  exports: [RankingsService],
})
export class RankingsModule {}
