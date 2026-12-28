import { withLeague } from './push.link';

describe('withLeague (V8 item 8)', () => {
  it('adds the league to a plain path', () => {
    expect(withLeague('/league/waivers', 7)).toBe('/league/waivers?league=7');
  });

  it('adds it after an existing query', () => {
    expect(withLeague('/my-team/trade-center?tab=block', 21)).toBe(
      '/my-team/trade-center?tab=block&league=21',
    );
  });

  it('keeps a hash at the end', () => {
    expect(withLeague('/league/news#top', 3)).toBe('/league/news?league=3#top');
  });

  it('leaves links without a league or outside the app alone', () => {
    expect(withLeague('/home', null)).toBe('/home');
    expect(withLeague(null, 5)).toBeNull();
    expect(withLeague('https://example.com/x', 5)).toBe(
      'https://example.com/x',
    );
  });
});
