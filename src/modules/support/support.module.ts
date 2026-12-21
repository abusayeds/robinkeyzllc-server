import { Module } from '@nestjs/common';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';

/** V6 (page 42): Submit a ticket and Suggestions. */
@Module({
  controllers: [SupportController],
  providers: [SupportService],
})
export class SupportModule {}
