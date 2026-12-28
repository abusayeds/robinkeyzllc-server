import { Module } from '@nestjs/common';
import { HistoryModule } from '../history/history.module';
import { PlayerModule } from '../player/player.module';
import { ImportController } from './import.controller';
import { ImportService } from './import.service';

@Module({
  // HistoryModule: V8 item 4 — the import is the league's starting snapshot.
  imports: [PlayerModule, HistoryModule],
  controllers: [ImportController],
  providers: [ImportService],
  exports: [ImportService],
})
export class ImportModule {}
