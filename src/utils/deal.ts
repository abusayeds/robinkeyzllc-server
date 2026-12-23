/**
 * V7 item 15: a player can hold two active contracts, his current deal and an
 * agreed extension that starts the season after it ends. The screens show
 * them as one deal: the current contract (its id, type and terms), with the
 * extension's seasons added after its own and the end year moved to the
 * extension's last season.
 *
 * Returns null for no contracts. With one contract it is returned as is.
 */
export function playerDeal<
  T extends {
    endSeasonStartYear: number;
    startSeasonStartYear?: number;
    years: { seasonStartYear: number }[];
  },
>(contracts: T[]): T | null {
  if (contracts.length === 0) return null;
  if (contracts.length === 1) return contracts[0];

  const startOf = (c: T) =>
    c.startSeasonStartYear ??
    Math.min(...c.years.map((y) => y.seasonStartYear), c.endSeasonStartYear);
  const sorted = [...contracts].sort(
    (a, b) =>
      startOf(a) - startOf(b) || a.endSeasonStartYear - b.endSeasonStartYear,
  );
  const current = sorted[0];

  return {
    ...current,
    endSeasonStartYear: Math.max(...sorted.map((c) => c.endSeasonStartYear)),
    years: sorted
      .flatMap((c) => c.years)
      .sort((a, b) => a.seasonStartYear - b.seasonStartYear),
  };
}
