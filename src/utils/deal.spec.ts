import { playerDeal } from './deal';

describe('V7 item 15: current deal and extension shown as one', () => {
  const current = {
    id: 654,
    startSeasonStartYear: 2026,
    endSeasonStartYear: 2026,
    years: [{ seasonStartYear: 2026, salary: 29_616_071 }],
  };
  const extension = {
    id: 1667,
    startSeasonStartYear: 2027,
    endSeasonStartYear: 2030,
    years: [2027, 2028, 2029, 2030].map((seasonStartYear) => ({
      seasonStartYear,
      salary: 4_000_000,
    })),
  };

  it('keeps the current deal and adds the extension years after it', () => {
    // Either order from the database gives the same deal (RJ Barrett).
    for (const list of [
      [current, extension],
      [extension, current],
    ]) {
      const deal = playerDeal(list)!;
      expect(deal.id).toBe(654);
      expect(deal.startSeasonStartYear).toBe(2026);
      expect(deal.endSeasonStartYear).toBe(2030);
      expect(deal.years.map((y) => y.seasonStartYear)).toEqual([
        2026, 2027, 2028, 2029, 2030,
      ]);
    }
  });

  it('one contract as is, none as null', () => {
    expect(playerDeal([current])).toBe(current);
    expect(playerDeal([])).toBeNull();
  });
});
