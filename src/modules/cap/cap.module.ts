import { Global, Module } from '@nestjs/common';
import { CapController, LeagueCapController } from './cap.controller';
import { CapService } from './cap.service';
import { AverageSalaryService } from './average-salary.service';
import { HardCapService } from './hard-cap.service';
import { CapHoldService } from './cap-hold.service';
import { TaxHistoryService } from './tax-history.service';

// Global: tiers, thresholds and matching bands are read by trades, salaries,
// free agency, rosters and the overview. Importing it into six modules would
// be the same thing written six times.
@Global()
@Module({
  controllers: [CapController, LeagueCapController],
  providers: [
    CapService,
    HardCapService,
    AverageSalaryService,
    TaxHistoryService,
    CapHoldService,
  ],
  exports: [
    CapService,
    HardCapService,
    AverageSalaryService,
    TaxHistoryService,
    CapHoldService,
  ],
})
export class CapModule {}
