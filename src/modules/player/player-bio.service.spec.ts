import { positionName, tradeText } from './player-bio.service';

// V8 item 14 — the Bio tab's wording.
describe('player bio', () => {
  it('names a trade from his side', () => {
    expect(
      tradeText(
        [
          {
            name: 'Test Team',
            players: [{ name: 'Tyler Herro' }],
            picks: [],
          },
          {
            name: 'Mannheim Minotaurs',
            players: [{ name: 'Kevin Huerter' }],
            picks: [{ label: '2028 2nd Round Pick' }],
          },
        ],
        'Tyler Herro',
      ),
    ).toBe(
      'Traded to Test Team from Mannheim Minotaurs for Kevin Huerter and a 2028 2nd round pick',
    );
  });

  it('is null when he is not in the trade', () => {
    expect(tradeText([{ name: 'A', players: [] }], 'Nobody')).toBeNull();
  });

  it('spells positions out', () => {
    expect(positionName('G')).toBe('Guard');
    expect(positionName('F-C')).toBe('Forward-Center');
    expect(positionName(null)).toBeNull();
  });
});
