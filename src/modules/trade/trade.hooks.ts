import { Injectable } from '@nestjs/common';

/**
 * Dynamic Free Agency's say in trades (spec §10, §13), without the trade
 * module importing free agency (which imports trades). The free agency
 * module fills these in when it starts; with nothing registered, trades
 * behave exactly as before.
 */
export type TradeAssetLike = {
  kind: string;
  fromTeamId: number;
  toTeamId: number;
  leaguePlayerId: number | null;
  salary: number;
};

export type TradeDfaHooks = {
  /** Why this player can't be traded now (free agent, agreed deal, locked in a sign-and-trade package…), or null. */
  playerBlockedReason(
    leagueId: number,
    leaguePlayerId: number,
    fromTeamId: number,
    tradeId: number | null,
  ): Promise<string | null>;
  /**
   * Throws when the trade would break a team's live offers (409, with the
   * conflicts to resolve) or make an agreed deal impossible to sign (400).
   * `teamIds` are the teams to check (the acting team, or all at processing).
   */
  assertNoConflicts(
    leagueId: number,
    assets: TradeAssetLike[],
    teamIds: number[],
    tradeId: number | null,
  ): Promise<void>;
  /** Every team accepted. True when free agency took it over (a sign-and-trade). */
  onAllAccepted(leagueId: number, tradeId: number): Promise<boolean>;
  /** A team declined, or the proposer withdrew. */
  onClosed(leagueId: number, tradeId: number, how: 'declined' | 'withdrawn'): Promise<void>;
};

@Injectable()
export class TradeHooks {
  dfa: TradeDfaHooks | null = null;
}
