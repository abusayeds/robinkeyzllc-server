import { PrismaService } from '../../prisma/prisma.service';
import { draftYearLabel } from '../draft/draft.rules';
import {
  cityOf,
  describeProtection,
  lotterySize,
  neverConveysWarning,
  shortPick,
  type ResolutionResult,
} from '../draft/pick-terms';

/**
 * V8 item 5 — what a trade review shows for each pick asset: its full chain
 * in plain words and a status. Before the draft: Protected, Swap right or
 * Pending. After the draft order is set: Rolled over, Swapped, Not used or
 * Decided.
 */
export type PickDealView = {
  title: string;
  chip:
    | 'Protected'
    | 'Swap right'
    | 'Pending'
    | 'Rolled over'
    | 'Swapped'
    | 'Not used'
    | 'Decided'
    | null;
  text: string;
  status: string | null;
  warning: string | null;
};

type DealAsset = {
  id: number;
  kind: string;
  fromTeamId: number;
  toTeamId: number;
  draftPickId?: number | null;
  protectedTopN: number | null;
  protectionOutcome: string | null;
  protectionFinalYear: number | null;
  rolloverTopN: number | null;
  convertSecondRounds: number | null;
  conveysAfterPickId: number | null;
  protectionSteps: unknown;
  secondRounds: unknown;
  swapWithPickId: number | null;
  swapTopN: number | null;
  choiceMode: string | null;
  choicePickIds: number[];
  draftPick: { id: number; seasonStartYear: number; round: number } | null;
};

const ordinal = (round: number) =>
  round === 1 ? '1st' : round === 2 ? '2nd' : `${round}th`;

const list = (items: string[]) =>
  items.length <= 1
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

export async function pickDealViews(
  prisma: PrismaService,
  leagueId: number,
  trades: { id: number; assets: DealAsset[] }[],
): Promise<Map<number, PickDealView>> {
  const views = new Map<number, PickDealView>();
  const assets = trades.flatMap((trade) =>
    trade.assets.map((asset) => ({ ...asset, tradeId: trade.id })),
  );
  const pickAssets = assets.filter(
    (asset) =>
      asset.kind === 'pickChoice' ||
      (asset.kind === 'draftPick' && asset.draftPick),
  );
  if (pickAssets.length === 0) return views;

  const tradeIds = [...new Set(pickAssets.map((asset) => asset.tradeId))];
  const [teams, settings, picks, swaps, choices, resolutions] =
    await Promise.all([
      prisma.team.findMany({
        where: { leagueId },
        select: { id: true, name: true },
      }),
      prisma.leagueSettings.findUnique({
        where: { leagueId },
        select: { lotteryTeams: true },
      }),
      prisma.draftPick.findMany({
        where: { leagueId },
        select: {
          id: true,
          seasonStartYear: true,
          round: true,
          originalTeamId: true,
          protectedTopN: true,
        },
      }),
      prisma.pickSwap.findMany({ where: { tradeId: { in: tradeIds } } }),
      prisma.pickChoice.findMany({ where: { tradeId: { in: tradeIds } } }),
      prisma.draftResolution.findMany({
        where: { leagueId },
        orderBy: { seasonStartYear: 'asc' },
        select: { results: true },
      }),
    ]);

  const city = (teamId: number) =>
    cityOf(teams.find((team) => team.id === teamId)?.name ?? 'Team');
  const pickOf = (id: number) => picks.find((pick) => pick.id === id) ?? null;
  const lottery = lotterySize(teams.length, settings?.lotteryTeams ?? null);
  const results = resolutions.flatMap(
    (row) => (row.results as unknown as ResolutionResult[]) ?? [],
  );
  const protectionResult = (pickId: number) =>
    results.find((one) => one.kind === 'protection' && one.pickId === pickId) ??
    null;

  for (const asset of pickAssets) {
    // Better or worse of 2-3 picks.
    if (asset.kind === 'pickChoice') {
      const group = asset.choicePickIds
        .map(pickOf)
        .filter((pick): pick is NonNullable<typeof pick> => !!pick);
      if (group.length === 0) continue;
      const year = group[0].seasonStartYear;
      const round = group[0].round;
      const mode = asset.choiceMode === 'better' ? 'Better' : 'Worse';
      const row = choices.find(
        (one) =>
          one.tradeId === asset.tradeId &&
          one.pickIds.join() === asset.choicePickIds.join(),
      );
      const decided = row && row.status !== 'pending';
      views.set(asset.id, {
        title: `${mode} of ${list(group.map((pick) => city(pick.originalTeamId)))} ${draftYearLabel(year)} ${ordinal(round)}s`,
        chip: decided ? 'Decided' : 'Pending',
        text: decided
          ? (row.result ?? '')
          : `Decided when the ${draftYearLabel(year)} draft order is set. ${city(asset.fromTeamId)} keeps the other pick${group.length > 2 ? 's' : ''}.`,
        status: null,
        warning: null,
      });
      continue;
    }

    const pick = asset.draftPick!;
    const original = pickOf(pick.id);
    const originalCity = city(original?.originalTeamId ?? asset.fromTeamId);
    const year = draftYearLabel(pick.seasonStartYear);

    // A pick swap.
    if (asset.swapWithPickId) {
      const holder = pickOf(asset.swapWithPickId);
      const receiver = city(asset.toTeamId);
      const theirs =
        holder && holder.originalTeamId !== asset.toTeamId
          ? `the ${city(holder.originalTeamId)} ${year} ${ordinal(pick.round)}`
          : `its ${year} ${ordinal(pick.round)}`;
      const row = swaps.find(
        (one) => one.tradeId === asset.tradeId && one.givingPickId === pick.id,
      );
      const done = row && row.status !== 'pending';
      views.set(asset.id, {
        title: `${year} ${ordinal(pick.round)} Round Swap`,
        chip: done
          ? row.status === 'swapped'
            ? 'Swapped'
            : 'Not used'
          : 'Swap right',
        text: done
          ? (row.result ?? '')
          : `${receiver} can swap ${theirs} for ${originalCity}'s.${asset.swapTopN ? ` No swap if ${originalCity}'s pick is top-${asset.swapTopN}.` : ''} Automatic.`,
        status: null,
        warning: null,
      });
      continue;
    }

    // A pick, protected or not.
    const keeperCity = city(asset.fromTeamId);
    const title = shortPick(originalCity, pick.seasonStartYear, pick.round);
    const terms = {
      ...asset,
      seasonStartYear: pick.seasonStartYear,
      round: pick.round,
    };
    const text = describeProtection(terms, {
      lottery,
      keeperCity,
      second: (id) => {
        const second = pickOf(id);
        return second
          ? { year: second.seasonStartYear, city: city(second.originalTeamId) }
          : null;
      },
    });
    if (!asset.protectedTopN) {
      views.set(asset.id, {
        title,
        chip: null,
        text,
        status: null,
        warning: null,
      });
      continue;
    }

    // Follow the obligation through every draft that has decided it.
    let result = protectionResult(pick.id);
    let latest: ResolutionResult | null = null;
    while (result) {
      latest = result;
      result =
        result.status === 'rolledOver' && result.nextPickId
          ? protectionResult(result.nextPickId)
          : null;
    }
    if (!latest) {
      views.set(asset.id, {
        title,
        chip: 'Protected',
        text,
        status: `Status: waiting on the ${year} draft`,
        warning: neverConveysWarning(terms, {
          pick: title,
          receiverCity: city(asset.toTeamId),
          keeperCity,
        }),
      });
      continue;
    }
    const now = latest.nextPickId ? pickOf(latest.nextPickId) : null;
    views.set(asset.id, {
      title: now
        ? shortPick(city(now.originalTeamId), now.seasonStartYear, now.round)
        : title,
      chip: latest.status === 'rolledOver' ? 'Rolled over' : 'Decided',
      text: latest.message,
      status: null,
      warning: null,
    });
  }

  return views;
}
