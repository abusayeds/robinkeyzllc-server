import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppError } from '../../common/errors/appError';

const BASE_URL = 'https://api.balldontlie.io';

/** The largest page the API allows. Fewer, bigger pages means fewer requests. */
const PER_PAGE = 100;

/**
 * GOAT allows 600 requests a minute. 150ms between pages is 400 an hour, far
 * below it, and leaves room for the other jobs to run at the same time.
 */
const PAGE_DELAY_MS = 150;

/** A page of results, as balldontlie returns them. */
type Page<T> = {
  data: T[];
  meta?: { next_cursor?: number | null; per_page?: number };
};

export type BdlTeam = {
  id: number;
  abbreviation: string;
  city: string;
  conference: string | null;
  division: string | null;
  full_name: string;
  name: string;
};

export type BdlPlayer = {
  id: number;
  first_name: string;
  last_name: string;
  position: string | null;
  height: string | null;
  weight: string | null;
  jersey_number: string | null;
  college: string | null;
  country: string | null;
  draft_year: number | null;
  draft_round: number | null;
  draft_number: number | null;
  team: BdlTeam | null;
};

export type BdlGame = {
  id: number;
  date: string;
  season: number;
  status: string;
  period: number;
  postseason: boolean;
  home_team_score: number;
  visitor_team_score: number;
  home_team: BdlTeam;
  visitor_team: BdlTeam;
};

/** V8 item 9: one season of one player's contract, from /v1/contracts/teams. */
export type BdlContractSeason = {
  player_id: number;
  season: number;
  team_id: number;
  cap_hit: number | null;
  base_salary: number | null;
};

/** V8 item 9: one deal, from /v1/contracts/players/aggregate. */
export type BdlContractAggregate = {
  player_id: number;
  start_year: number;
  end_year: number;
  contract_type: string | null;
  contract_status: string | null;
  contract_notes: string[] | null;
};

/** One player's line, the shape both /stats and /box_scores use. */
export type BdlStatLine = {
  min: string | null;
  fgm: number | null;
  fga: number | null;
  fg3m: number | null;
  fg3a: number | null;
  ftm: number | null;
  fta: number | null;
  oreb: number | null;
  dreb: number | null;
  reb: number | null;
  ast: number | null;
  stl: number | null;
  blk: number | null;
  turnover: number | null;
  pf: number | null;
  pts: number | null;
  player: { id: number };
};

/**
 * A day's box scores. One game per entry, each side carrying its own lines.
 *
 * The endpoint is not paginated and not cursored: a date's games arrive in
 * one response, which is why it is read with `get` rather than `paginate`.
 */
export type BdlBoxScore = {
  id: number;
  date: string;
  season: number;
  status: string;
  postseason: boolean;
  home_team_score: number;
  visitor_team_score: number;
  home_team: BdlTeam & { players: BdlStatLine[] };
  visitor_team: BdlTeam & { players: BdlStatLine[] };
};

/**
 * A season's averages as balldontlie publishes them.
 *
 * The figures sit under `stats`, which also carries ranks, win-loss counts
 * and a dozen other columns this app has no use for; only the ones a card
 * shows are typed. Percentages come back as a fraction (0.482), which is why
 * the store multiplies them, and `min` is a number of minutes per game
 * rather than the "32:14" a box score uses.
 */
export type BdlSeasonAverage = {
  player: { id: number; first_name?: string; last_name?: string };
  season: number;
  season_type: string;
  stats: {
    gp: number | null;
    min: number | null;
    pts: number | null;
    reb: number | null;
    ast: number | null;
    stl: number | null;
    blk: number | null;
    tov: number | null;
    fg3m: number | null;
    fg_pct: number | null;
    ft_pct: number | null;
    fg3_pct: number | null;
    /** Per-game makes and attempts: V6 rankings score FG% and FT% by volume. */
    fgm: number | null;
    fga: number | null;
    ftm: number | null;
    fta: number | null;
    /** His age that season. The only place the feed gives one on any tier. */
    age: number | null;
  };
};

export type BdlInjury = {
  player: { id: number };
  return_date: string | null;
  description: string | null;
  status: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

@Injectable()
export class BalldontlieClient {
  private readonly logger = new Logger(BalldontlieClient.name);

  constructor(private readonly config: ConfigService) {}

  /** False when no key is configured, so callers can say so before starting. */
  get isConfigured(): boolean {
    return Boolean(this.config.get<string>('BALLDONTLIE_API_KEY'));
  }

  private get apiKey(): string {
    const key = this.config.get<string>('BALLDONTLIE_API_KEY');
    if (!key) {
      throw new AppError(
        HttpStatus.FAILED_DEPENDENCY,
        'BALLDONTLIE_API_KEY is not set. Add it to the environment before running a sync.',
      );
    }
    return key;
  }

  /**
   * One request. The key goes in a bare `Authorization` header — balldontlie
   * does not use the `Bearer` prefix.
   */
  private async get<T>(path: string, params: Record<string, string>) {
    const url = new URL(path, BASE_URL);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return this.getUrl<T>(url);
  }

  /** The same request, for a URL a caller has already built. */
  private async getUrl<T>(url: URL) {
    const path = url.pathname;

    const response = await fetch(url, {
      headers: { Authorization: this.apiKey },
    });

    if (response.status === 401) {
      throw new AppError(
        HttpStatus.FAILED_DEPENDENCY,
        'balldontlie rejected the API key.',
      );
    }
    if (response.status === 429) {
      throw new AppError(
        HttpStatus.TOO_MANY_REQUESTS,
        'balldontlie rate limit reached. Try again shortly.',
      );
    }
    if (!response.ok) {
      throw new AppError(
        HttpStatus.BAD_GATEWAY,
        `balldontlie answered ${response.status} for ${path}.`,
      );
    }

    return (await response.json()) as Page<T>;
  }

  /**
   * Walks every page of an endpoint, yielding one page at a time.
   *
   * A generator rather than a list: the player endpoint runs to thousands of
   * rows, and holding them all in memory to write them once would make a
   * failure halfway through lose everything before it.
   */
  async *paginate<T>(
    path: string,
    params: Record<string, string> = {},
    startCursor?: string,
  ): AsyncGenerator<{ rows: T[]; cursor: string | null }> {
    let cursor: string | null = startCursor ?? null;
    let pages = 0;

    for (;;) {
      const page: Page<T> = await this.get<T>(path, {
        ...params,
        per_page: String(PER_PAGE),
        ...(cursor ? { cursor } : {}),
      });

      const next = page.meta?.next_cursor;
      cursor = next === null || next === undefined ? null : String(next);
      pages += 1;

      yield { rows: page.data ?? [], cursor };

      if (!cursor) break;
      await sleep(PAGE_DELAY_MS);
    }

    this.logger.log(`${path}: ${pages} page(s)`);
  }

  teams() {
    return this.paginate<BdlTeam>('/v1/teams');
  }

  /**
   * Active players only. The full roll includes everyone who ever played,
   * which is tens of thousands of rows a fantasy league has no use for.
   */
  activePlayers(startCursor?: string) {
    return this.paginate<BdlPlayer>('/v1/players/active', {}, startCursor);
  }

  /** Every game between two dates, inclusive. Free tier. */
  games(startDate: string, endDate: string, startCursor?: string) {
    return this.paginate<BdlGame>(
      '/v1/games',
      { start_date: startDate, end_date: endDate },
      startCursor,
    );
  }

  /**
   * Every line played on one date, in one request.
   *
   * GOAT only, and the reason the nightly job is cheap: the alternative,
   * /v1/stats, is asked per player and would be hundreds of requests for the
   * same information.
   */
  async boxScores(date: string): Promise<BdlBoxScore[]> {
    const page = await this.get<BdlBoxScore>('/v1/box_scores', { date });
    return page.data ?? [];
  }

  /**
   * V8 item 9: one team's contracts for one season (cap hit per player).
   * GOAT only.
   */
  teamContracts(bdlTeamId: number, season: number) {
    return this.paginate<BdlContractSeason>('/v1/contracts/teams', {
      team_id: String(bdlTeamId),
      season: String(season),
    });
  }

  /**
   * V8 item 9: a player's deals, current and past, with their type and the
   * notes that carry options and guarantees. One request per player: the
   * endpoint takes nothing but a player_id.
   */
  async contractAggregates(bdlPlayerId: number) {
    const page = await this.get<BdlContractAggregate>(
      '/v1/contracts/players/aggregate',
      { player_id: String(bdlPlayerId) },
    );
    return page.data ?? [];
  }

  /** Every player currently carrying an injury. Cursor paginated. */
  playerInjuries() {
    return this.paginate<BdlInjury>('/v1/player_injuries');
  }

  /**
   * One season's averages for the whole league, a page at a time.
   *
   * Asked for rather than worked out from stored lines: this deployment only
   * holds the nights it has pulled, so averaging those gives a figure over
   * however many games happen to be stored.
   *
   * `/v1/season_averages` used to take a list of player ids and is no longer
   * that endpoint — it now answers 400 for anything but a single `player_id`,
   * and the figures moved under a `stats` object with different key names.
   * `/v1/season_averages/general` is the replacement. It does accept
   * `player_ids[]`, but it also paginates: a hundred ids came back as the
   * first twenty-five rows and no warning, which is the kind of silence that
   * leaves three quarters of a league looking like it never played. Walking
   * the season by cursor costs the same six requests and cannot do that.
   */
  seasonAverages(season: number) {
    return this.paginate<BdlSeasonAverage>('/v1/season_averages/general', {
      season: String(season),
      // The defaults, named rather than assumed: the endpoint also serves
      // playoff rows and advanced splits, and a card wants neither.
      season_type: 'regular',
      type: 'base',
    });
  }
}
