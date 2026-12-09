import { Global, Module } from '@nestjs/common';
import { FreeAgencyModule } from '../free-agency/free-agency.module';
import { NewsModule } from '../news/news.module';
import { ContractActionsController } from './contract-actions.controller';
import { ContractActionsService } from './contract-actions.service';

// Global: the trade and extension routes ask it whether a player may be
// traded or extended today.
@Global()
@Module({
  imports: [FreeAgencyModule, NewsModule],
  controllers: [ContractActionsController],
  providers: [ContractActionsService],
  exports: [ContractActionsService],
})
export class ContractActionsModule {}
