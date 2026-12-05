import { Module } from '@nestjs/common';
import { NewsModule } from '../news/news.module';
import { TaxHistoryAdminService } from './tax-history-admin.service';
import { TaxHistoryController } from './tax-history.controller';

// V5 — writing the Repeat Taxpayer history. Reading it is the global cap
// module's TaxHistoryService, which trades and salaries use.
@Module({
  imports: [NewsModule],
  controllers: [TaxHistoryController],
  providers: [TaxHistoryAdminService],
  exports: [TaxHistoryAdminService],
})
export class TaxHistoryModule {}
