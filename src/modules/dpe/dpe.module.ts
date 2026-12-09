import { Global, Module } from '@nestjs/common';
import { NotificationModule } from '../notification/notification.module';
import { DpeController } from './dpe.controller';
import { DpeService } from './dpe.service';

// Global: free agency signs with an approved exception, the overview counts
// pending requests and the contracts menu reads each player's state.
@Global()
@Module({
  imports: [NotificationModule],
  controllers: [DpeController],
  providers: [DpeService],
  exports: [DpeService],
})
export class DpeModule {}
