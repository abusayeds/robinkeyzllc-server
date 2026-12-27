import { buildDefaultCalendar } from '../league/calendar.template';
import { seasonLabel, type RuleDates } from '../league/rule-dates';
import {
  convertAction,
  extensionAction,
  menuFor,
  offerSheetAction,
  qualifyingOfferAction,
  renounceAction,
  resignAction,
  signDraftPickAction,
  teamOptionAction,
  tradeAction,
  waiveAction,
  type ContractView,
  type PlayerView,
  type TeamView,
} from './contract-actions.rules';

// The default calendar: league year Apr 19, trade deadline Feb 28, Finals
// (end of fantasy season) Apr 4, rookie option Oct 31, QO deadline Jul 16,
// QO withdrawal Jul 30, moratorium Jul 17-18, Dec 15, regular season Oct 20
// to Mar 14, draft Jul 5.
const dates = (year: number): RuleDates => {
  const out = {} as RuleDates;
  for (const row of buildDefaultCalendar(seasonLabel(year))) {
    if (row.key) out[row.key] = { start: row.startDate, end: row.endDate };
  }
  return out;
};
const on = (s: string) => new Date(`${s}T12:00:00.000Z`);
const Y = 2026;

const contract = (over: Partial<ContractView> = {}): ContractView => ({
  id: 1,
  contractType: 'standard',
  source: 'import',
  signedSeasonStartYear: 2023,
  startSeasonStartYear: 2023,
  endSeasonStartYear: 2027,
  createdAt: on('2026-04-01'),
  rfaOnExpiry: false,
  qualifyingOfferStatus: null,
  qualifyingOfferAmount: null,
  draftRound: null,
  draftPick: null,
  years: [],
  ...over,
});

const player = (over: Partial<PlayerView> = {}): PlayerView => ({
  leaguePlayerId: 1,
  name: 'Test Player',
  status: 'rostered',
  slotType: 'standard',
  yearsOfService: 6,
  contract: contract(),
  hasExtension: false,
  hasCapHold: false,
  onTradeBlock: false,
  draftSlot: null,
  offerSheet: null,
  signedOfferSheet: false,
  ...over,
});

const team: TeamView = {
  standardCount: 13,
  maxRoster: 15,
  twoWayCount: 1,
  maxTwoWay: 3,
};

describe('3.2 Waive', () => {
  it('shows for a player under contract', () => {
    expect(waiveAction(player())?.state).toBe('shown');
  });
  it('is hidden for a free agent who is only a cap hold', () => {
    expect(
      waiveAction(player({ status: 'rightsHeld', hasCapHold: true })),
    ).toBeNull();
  });
});

describe('3.3 Trade', () => {
  it('is open in December for a veteran', () => {
    expect(tradeAction(player(), Y, dates, on('2026-12-08'))?.state).toBe(
      'shown',
    );
  });
  it('is closed after the trade deadline until the day after the Finals', () => {
    const a = tradeAction(player(), Y, dates, on('2027-03-01'));
    expect(a?.state).toBe('disabled');
    expect(a?.reason).toMatch(/Feb 28.*Apr 5/);
    expect(tradeAction(player(), Y, dates, on('2027-04-05'))?.state).toBe(
      'shown',
    );
  });
  // Dynamic FA §13: trades stay open through the moratorium so teams can clear space.
  it('is open during the moratorium', () => {
    expect(tradeAction(player(), Y, dates, on('2026-07-17'))?.state).toBe(
      'shown',
    );
  });
  it('waits until Dec 15 for a summer signing', () => {
    const p = player({
      contract: contract({
        source: 'signing',
        signedSeasonStartYear: Y,
        createdAt: on('2026-07-20'),
      }),
    });
    expect(tradeAction(p, Y, dates, on('2026-12-08'))?.reason).toMatch(
      /tradeable from Dec 15, 2026/,
    );
    expect(tradeAction(p, Y, dates, on('2026-12-15'))?.state).toBe('shown');
  });
  it('waits three months when that is later than Dec 15', () => {
    const p = player({
      contract: contract({
        source: 'signing',
        signedSeasonStartYear: Y,
        createdAt: on('2026-11-20'),
      }),
    });
    expect(tradeAction(p, Y, dates, on('2027-01-10'))?.reason).toMatch(
      /Feb 20, 2027/,
    );
  });
});

describe('3.4 Offer Extension', () => {
  it('is hidden before a veteran is eligible', () => {
    const p = player({
      contract: contract({
        signedSeasonStartYear: 2025,
        startSeasonStartYear: 2025,
        endSeasonStartYear: 2028,
      }),
    });
    expect(extensionAction(p, Y, dates, on('2026-09-01'))).toBeNull();
  });
  it('waits three seasons on a five-year deal', () => {
    const p = player({
      contract: contract({
        signedSeasonStartYear: 2024,
        startSeasonStartYear: 2024,
        endSeasonStartYear: 2028,
      }),
    });
    expect(extensionAction(p, Y, dates, on('2026-09-01'))).toBeNull();
  });
  it('shows for a veteran with seasons left until the deadline, then greys', () => {
    const p = player({
      contract: contract({
        signedSeasonStartYear: 2024,
        startSeasonStartYear: 2024,
        endSeasonStartYear: 2027,
      }),
    });
    expect(extensionAction(p, Y, dates, on('2026-09-01'))?.state).toBe('shown');
    const late = extensionAction(p, Y, dates, on('2026-12-08'));
    expect(late?.state).toBe('disabled');
    expect(late?.reason).toMatch(/Oct 19, 2026.*Apr 19, 2027/);
  });
  it('shows all league year in the final season', () => {
    const p = player({ contract: contract({ endSeasonStartYear: Y }) });
    expect(extensionAction(p, Y, dates, on('2027-02-01'))?.state).toBe('shown');
  });
  it('rookie scale: final season, until the day before the regular season', () => {
    const p = player({
      contract: contract({
        contractType: 'rookieScale',
        startSeasonStartYear: 2023,
        endSeasonStartYear: Y,
      }),
    });
    expect(extensionAction(p, Y, dates, on('2026-10-19'))?.state).toBe('shown');
    expect(extensionAction(p, Y, dates, on('2026-10-20'))?.state).toBe(
      'disabled',
    );
    const early = player({
      contract: contract({
        contractType: 'rookieScale',
        startSeasonStartYear: 2024,
        endSeasonStartYear: 2027,
      }),
    });
    expect(extensionAction(early, Y, dates, on('2026-09-01'))).toBeNull();
  });
  it('is hidden for two-way players', () => {
    expect(
      extensionAction(
        player({
          slotType: 'twoWay',
          contract: contract({ endSeasonStartYear: Y }),
        }),
        Y,
        dates,
        on('2026-09-01'),
      ),
    ).toBeNull();
  });
});

describe('3.5 Team options', () => {
  const rookie = (decision: 'exercised' | 'declined' | null = null) =>
    player({
      contract: contract({
        contractType: 'rookieScale',
        startSeasonStartYear: 2025,
        endSeasonStartYear: 2028,
        years: [
          {
            seasonStartYear: 2025,
            salary: 5e6,
            optionType: null,
            optionDecision: null,
          },
          {
            seasonStartYear: 2026,
            salary: 5.25e6,
            optionType: null,
            optionDecision: null,
          },
          {
            seasonStartYear: 2027,
            salary: 5.5e6,
            optionType: 'team',
            optionDecision: decision,
          },
          {
            seasonStartYear: 2028,
            salary: 7e6,
            optionType: 'team',
            optionDecision: null,
          },
        ],
      }),
    });
  // V8 item 3: an option is decided in its own league year, after the rollover.
  it('rookie option: open until Oct 31 of its own season', () => {
    const a = teamOptionAction(rookie(), dates, on('2027-10-31'));
    expect(a?.state).toBe('shown');
    expect(a?.detail?.seasonStartYear).toBe(2027);
    expect(teamOptionAction(rookie(), dates, on('2027-11-01'))?.state).toBe(
      'disabled',
    );
  });
  it('moves to the next option once one is decided', () => {
    expect(
      teamOptionAction(rookie('exercised'), dates, on('2027-10-01')),
    ).toBeNull();
    expect(
      teamOptionAction(rookie('exercised'), dates, on('2028-05-01'))?.detail
        ?.seasonStartYear,
    ).toBe(2028);
  });
  // V8 item 3: the 2027-28 option is decided in the 2027-28 league year,
  // from its Contract Years Roll Over (Apr 19, 2027 on the default calendar)
  // through its option deadline (May 10, 2027), to the end of that day
  // Eastern. Until the rollover it is pending.
  it('veteran option: decided in its own league year, until its deadline', () => {
    const vet = player({
      contract: contract({
        endSeasonStartYear: 2027,
        years: [
          {
            seasonStartYear: 2026,
            salary: 9e6,
            optionType: null,
            optionDecision: null,
          },
          {
            seasonStartYear: 2027,
            salary: 9e6,
            optionType: 'team',
            optionDecision: null,
          },
        ],
      }),
    });
    expect(teamOptionAction(vet, dates, on('2026-05-10'))).toBeNull();
    expect(teamOptionAction(vet, dates, on('2027-04-18'))).toBeNull();
    expect(teamOptionAction(vet, dates, on('2027-04-19'))?.state).toBe('shown');
    expect(teamOptionAction(vet, dates, on('2027-05-10'))?.state).toBe('shown');
    // 11 PM Eastern on the deadline day is still that day, league time.
    expect(
      teamOptionAction(vet, dates, new Date('2027-05-11T03:00:00.000Z'))?.state,
    ).toBe('shown');
    expect(teamOptionAction(vet, dates, on('2027-05-11'))?.state).toBe(
      'disabled',
    );
  });
});

describe('3.6 Qualifying offer', () => {
  const rfa = (over: Partial<ContractView> = {}, p: Partial<PlayerView> = {}) =>
    player({
      yearsOfService: 3,
      contract: contract({ endSeasonStartYear: Y, ...over }),
      ...p,
    });
  it('is hidden before the Finals end', () => {
    expect(
      qualifyingOfferAction(rfa(), Y, dates, on('2027-04-04'), 5e6),
    ).toBeNull();
  });
  it('extend: from the day after the Finals to the QO deadline', () => {
    expect(
      qualifyingOfferAction(rfa(), Y, dates, on('2027-04-05'), 5e6)?.label,
    ).toBe('Extend Qualifying Offer');
    const rightsHeld = rfa({}, { status: 'rightsHeld' });
    expect(
      qualifyingOfferAction(rightsHeld, Y + 1, dates, on('2027-07-16'), 5e6)
        ?.state,
    ).toBe('shown');
    expect(
      qualifyingOfferAction(rightsHeld, Y + 1, dates, on('2027-07-17'), 5e6)
        ?.state,
    ).toBe('disabled');
  });
  it('is hidden for a veteran who will be unrestricted', () => {
    expect(
      qualifyingOfferAction(
        rfa({}, { yearsOfService: 6 }),
        Y,
        dates,
        on('2027-04-10'),
        5e6,
      ),
    ).toBeNull();
  });
  it('a first-round rookie will be restricted whatever his service', () => {
    const p = rfa({ contractType: 'rookieScale' }, { yearsOfService: 4 });
    expect(
      qualifyingOfferAction(p, Y, dates, on('2027-04-10'), 5e6)?.state,
    ).toBe('shown');
  });
  it('Dynamic FA: once issued, a qualifying offer is final (no withdraw)', () => {
    const p = rfa(
      { qualifyingOfferStatus: 'extended', qualifyingOfferAmount: 5e6 },
      { status: 'rightsHeld' },
    );
    expect(
      qualifyingOfferAction(p, Y + 1, dates, on('2027-07-10'), null),
    ).toBeNull();
  });
});

describe('3.7 Convert to standard', () => {
  const tw = player({
    slotType: 'twoWay',
    contract: contract({ contractType: 'twoWay' }),
  });
  it('shows until the end of the regular season', () => {
    expect(convertAction(tw, team, Y, dates, on('2027-03-14'))?.state).toBe(
      'shown',
    );
    expect(convertAction(tw, team, Y, dates, on('2027-03-15'))).toBeNull();
  });
  it('greys out with no open standard spot', () => {
    expect(
      convertAction(
        tw,
        { ...team, standardCount: 15 },
        Y,
        dates,
        on('2026-12-08'),
      )?.reason,
    ).toMatch(/No open standard roster spot/);
  });
});

describe('3.9 Renounce and 3.10 Re-sign', () => {
  const fa = player({
    status: 'rightsHeld',
    hasCapHold: true,
    contract: contract({ endSeasonStartYear: 2025 }),
  });
  it('both show for an own free agent with a cap hold', () => {
    expect(renounceAction(fa, Y, dates, on('2026-05-01'), 1e6)?.state).toBe(
      'shown',
    );
    expect(resignAction(fa, Y, dates, on('2026-05-01'))?.state).toBe('shown');
  });
  it('re-sign is hidden while an offer sheet waits on a match', () => {
    const signed = {
      ...fa,
      offerSheet: {
        offerId: 1,
        matchDeadline: on('2026-05-03'),
        hardCapProblem: null,
      },
    };
    expect(resignAction(signed, Y, dates, on('2026-05-01'))).toBeNull();
  });
  it('re-sign waits for negotiations to open', () => {
    expect(resignAction(fa, Y, dates, on('2026-04-20'))).toBeNull();
  });
  it('renounce is hidden for a restricted free agent until the QO is withdrawn', () => {
    const rfa = {
      ...fa,
      contract: contract({ endSeasonStartYear: 2025, rfaOnExpiry: true }),
    };
    expect(renounceAction(rfa, Y, dates, on('2026-05-01'), 1e6)).toBeNull();
    const withdrawn = {
      ...fa,
      contract: contract({
        endSeasonStartYear: 2025,
        rfaOnExpiry: true,
        qualifyingOfferStatus: 'withdrawn',
      }),
    };
    expect(
      renounceAction(withdrawn, Y, dates, on('2026-05-01'), 1e6)?.state,
    ).toBe('shown');
  });
});

describe('3.11 Offer sheet', () => {
  it('shows with the hours left, and is gone when the window closes', () => {
    const deadline = on('2026-12-09');
    const p = player({
      status: 'rightsHeld',
      offerSheet: { offerId: 9, matchDeadline: deadline, hardCapProblem: null },
    });
    expect(offerSheetAction(p, on('2026-12-08'))?.reason).toBe(
      '24 hours left to match',
    );
    expect(offerSheetAction(p, on('2026-12-09'))).toBeNull();
  });
});

describe('3.12 Sign draft pick', () => {
  const pick = (round: number) =>
    player({
      status: 'rightsHeld',
      contract: null,
      draftSlot: { round, pick: 5, seasonStartYear: Y },
    });
  it('shows from the day after the draft', () => {
    expect(
      signDraftPickAction(pick(1), team, dates, on('2026-07-05')),
    ).toBeNull();
    expect(
      signDraftPickAction(pick(1), team, dates, on('2026-07-06'))?.state,
    ).toBe('shown');
  });
  it('greys out with a full roster; a second-rounder may still go two-way', () => {
    const full = { ...team, standardCount: 15 };
    expect(
      signDraftPickAction(pick(1), full, dates, on('2026-08-01'))?.state,
    ).toBe('disabled');
    expect(
      signDraftPickAction(pick(2), full, dates, on('2026-08-01'))?.state,
    ).toBe('shown');
  });
});

describe('menu', () => {
  it('lists only what applies, in the client order', () => {
    const p = player({ contract: contract({ endSeasonStartYear: Y }) });
    const keys = menuFor(p, team, Y, dates, on('2026-12-08'), {
      qoAmount: null,
      holdAmount: null,
    }).map((a) => a.key);
    expect(keys).toEqual(['waive', 'trade', 'tradeBlock', 'extension']);
  });
  it('greys out Add to Trade Block for a player already listed', () => {
    const p = player({
      onTradeBlock: true,
      contract: contract({ endSeasonStartYear: Y }),
    });
    const block = menuFor(p, team, Y, dates, on('2026-12-08'), {
      qoAmount: null,
      holdAmount: null,
    }).find((a) => a.key === 'tradeBlock');
    expect(block?.state).toBe('disabled');
    expect(block?.reason).toBe('Already on the trade block.');
  });
  it('a 10-day player has only End 10-Day Contract (V6 5.1)', () => {
    const p = player({
      contract: contract({ contractType: 'tenDay', endSeasonStartYear: Y }),
    });
    const menu = menuFor(p, team, Y, dates, on('2027-01-10'), {
      qoAmount: null,
      holdAmount: null,
    });
    expect(menu.map((a) => a.key)).toEqual(['endTenDay']);
    expect(menu[0].label).toBe('End 10-Day Contract');
  });
  it('is empty for a waived player', () => {
    expect(
      menuFor(player({ status: 'waived' }), team, Y, dates, on('2026-12-08'), {
        qoAmount: null,
        holdAmount: null,
      }),
    ).toEqual([]);
  });
});
