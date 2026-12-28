import { Module } from '@nestjs/common';
import { CapModule } from '../cap/cap.module';
import { DynamicFaModule } from '../dynamic-fa/dynamic-fa.module';
import { SalaryModule } from '../salary/salary.module';
import { ScoringModule } from '../scoring/scoring.module';
import { TeamModule } from '../team/team.module';
import { HistoryController } from './history.controller';
import { HistoryService } from './history.service';

@Module({
  imports: [
    CapModule,
    DynamicFaModule,
    SalaryModule,
    ScoringModule,
    TeamModule,
  ],
  controllers: [HistoryController],
  providers: [HistoryService],
  exports: [HistoryService],
})
export class HistoryModule {}
