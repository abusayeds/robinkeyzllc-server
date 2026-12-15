import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { BalldontlieClient } from '../nba/balldontlie.client';
import { AvoraRankingsService } from './avora-rankings.service';

/**
 * V6 Phase 1 jobs (PDF page 42). One global run a night at 3 AM Eastern:
 * the launch backfill if it never ran, the season lock once the regular
 * season has ended (with the yearly weights after it), otherwise tonight's
 * scores. It reads balldontlie's season averages itself, so it does not wait
 * on the NBA sync.
 */
@Injectable()
export class RankingsJobsService {
  private readonly logger = new Logger(RankingsJobsService.name);
  private running = false;

  constructor(
    private readonly avora: AvoraRankingsService,
    private readonly bdl: BalldontlieClient,
  ) {}

  @Cron('0 3 * * *', { name: 'avora-rankings', timeZone: 'America/New_York' })
  async nightly() {
    if (!this.bdl.isConfigured) return;
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.avora.nightly();
      this.logger.log(`Avora rankings: ${JSON.stringify(result)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Swallowed: an unhandled rejection in a cron takes the process down,
      // and the run has written its own failed SyncRun row.
      this.logger.error(`Avora rankings failed: ${message}`);
    } finally {
      this.running = false;
    }
  }
}
