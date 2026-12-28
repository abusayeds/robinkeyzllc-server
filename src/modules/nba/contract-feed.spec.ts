import { feedContractType, feedSeasons, readSeasonNote } from './contract-feed';

const today = new Date(Date.UTC(2026, 11, 28));

describe('contract feed (V8 item 9)', () => {
  it('maps contract types', () => {
    expect(feedContractType('Rookie')).toBe('rookieScale');
    expect(feedContractType('two-way (1)')).toBe('twoWay');
    expect(feedContractType('Designated Veteran Extension')).toBe('supermax');
    expect(feedContractType('exhibit-10')).toBe('nonGuaranteed');
    expect(feedContractType('Veteran Extension')).toBe('standard');
    expect(feedContractType(null)).toBe('standard');
  });

  it('reads options, skipping exercised ones', () => {
    expect(
      readSeasonNote('Player Option (deadline 6/29/30)', 2029, today)
        .optionType,
    ).toBe('player');
    expect(
      readSeasonNote('Club Option (deadline 10/31/27)', 2028, today).optionType,
    ).toBe('team');
    expect(
      readSeasonNote(
        'Club Option (deadline 10/31/26, exercised 10/1/26)',
        2027,
        today,
      ).optionType,
    ).toBeNull();
    expect(
      readSeasonNote('Mutual Option (deadline 6/29/31)', 2031, today)
        .optionType,
    ).toBeNull();
  });

  it('reads guarantees', () => {
    expect(
      readSeasonNote('non-guaranteed, fully guaranteed 1/10/28', 2027, today),
    ).toEqual({
      optionType: null,
      guaranteeType: 'none',
      guaranteedAmount: null,
    });
    expect(
      readSeasonNote(
        'Player Option/$3,000,000 guaranteed (deadline 6/29/27), fully guaranteed 7/7/27',
        2027,
        today,
      ),
    ).toEqual({
      optionType: 'player',
      guaranteeType: 'partial',
      guaranteedAmount: 3000000,
    });
    // The date has passed: fully guaranteed now.
    expect(
      readSeasonNote(
        '$3,000,000 guaranteed, fully guaranteed 7/7/26',
        2026,
        today,
      ).guaranteeType,
    ).toBe('full');
    expect(
      readSeasonNote(
        '$1,174,789 guaranteed, fully guaranteed Opening Night',
        2026,
        today,
      ).guaranteeType,
    ).toBe('full');
  });

  it('builds a player’s seasons from this one to the end of his deal', () => {
    const rows = feedSeasons(
      new Map([
        [2025, 54126450],
        [2026, 58456566],
        [2027, 62786682],
        [2029, 71446914],
      ]),
      [
        {
          start_year: 2025,
          end_year: 2029,
          contract_type: 'Designated Veteran Extension',
          contract_status: 'CURRENT',
          contract_notes: ['2029-30: Player Option (deadline 6/29/29)'],
        },
        {
          start_year: 2021,
          end_year: 2025,
          contract_type: 'Designated Rookie Extension',
          contract_status: 'expired',
          contract_notes: ['2026-27: Team Option'],
        },
      ],
      2026,
      today,
    );
    expect(rows.map((r) => r.seasonStartYear)).toEqual([2026, 2027, 2029]);
    expect(rows[0]).toMatchObject({
      salary: 58456566,
      optionType: null,
      contractType: 'supermax',
      endSeasonStartYear: 2029,
    });
    expect(rows[2].optionType).toBe('player');
  });

  it('keeps a two-way deal, which the feed lists without a salary', () => {
    const twoWay = {
      start_year: 2026,
      end_year: 2026,
      contract_type: 'two-way',
      contract_status: 'CURRENT',
      contract_notes: null,
    };
    expect(
      feedSeasons(new Map([[2026, 0]]), [twoWay], 2026, today),
    ).toMatchObject([{ salary: 0, contractType: 'twoWay' }]);
    expect(
      feedSeasons(
        new Map([[2026, 0]]),
        [{ ...twoWay, contract_type: 'Free Agent' }],
        2026,
        today,
      ),
    ).toEqual([]);
  });
});
