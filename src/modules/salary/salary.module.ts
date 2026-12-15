import { Module } from '@nestjs/common';
import { DynamicFaModule } from '../dynamic-fa/dynamic-fa.module';
import { SalaryController } from './salary.controller';
import { SalaryService } from './salary.service';

@Module({
  // V6 — a years-of-service edit updates free agents already on a market.
  imports: [DynamicFaModule],
  controllers: [SalaryController],
  providers: [SalaryService],
  exports: [SalaryService],
})
export class SalaryModule {}
