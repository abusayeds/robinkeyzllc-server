import { leagueYearsOfService, storedYearsOfService } from './service-years';

// V8 item 3: years of service go up by one at the league's rollover.
describe('league years of service', () => {
  const sameSeason = { leagueYear: 2026, nbaSeason: 2026 };
  const rolledOver = { leagueYear: 2027, nbaSeason: 2026 };

  it('is the stored figure while the league is in the NBA season', () => {
    expect(
      leagueYearsOfService({ yearsOfService: 7, draftYear: 2019 }, sameSeason),
    ).toBe(7);
  });

  it('goes up by one after the league rolls into the next season', () => {
    expect(
      leagueYearsOfService({ yearsOfService: 7, draftYear: 2019 }, rolledOver),
    ).toBe(8);
    // Undrafted: counted from his first season, so the stored figure + 1.
    expect(
      leagueYearsOfService({ yearsOfService: 4, draftYear: null }, rolledOver),
    ).toBe(5);
    // A commissioner's figure moves with the league too.
    expect(
      leagueYearsOfService(
        { yearsOfService: 3, yearsOfServiceOverride: true, draftYear: 2019 },
        rolledOver,
      ),
    ).toBe(4);
  });

  it('starts a rookie drafted into the new league year at zero', () => {
    expect(
      leagueYearsOfService({ yearsOfService: 0, draftYear: 2027 }, rolledOver),
    ).toBe(0);
  });

  it('is the stored figure when no NBA season is known', () => {
    expect(
      leagueYearsOfService(
        { yearsOfService: 5 },
        { leagueYear: 2027, nbaSeason: null },
      ),
    ).toBe(5);
  });

  it('stores a typed figure so the league shows what was typed', () => {
    const stored = storedYearsOfService(6, rolledOver);
    expect(stored).toBe(5);
    expect(
      leagueYearsOfService(
        { yearsOfService: stored, yearsOfServiceOverride: true },
        rolledOver,
      ),
    ).toBe(6);
  });
});
