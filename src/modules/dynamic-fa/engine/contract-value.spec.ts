import { contractValueZone } from './ask';

describe('V7 item 14 — contract value zone', () => {
  it('Tyler Herro: $33.0M against $28.4M is 116%, overpaid', () => {
    expect(contractValueZone(33_000_000, 28_400_000)).toBe('overpaid');
  });

  it('85% to 115% is fair, both ends included', () => {
    expect(contractValueZone(85, 100)).toBe('fair');
    expect(contractValueZone(115, 100)).toBe('fair');
    expect(contractValueZone(100, 100)).toBe('fair');
  });

  it('under 85% is a bargain', () => {
    expect(contractValueZone(84.9, 100)).toBe('bargain');
  });

  it('nothing to compare gives no zone', () => {
    expect(contractValueZone(0, 100)).toBeNull();
    expect(contractValueZone(100, 0)).toBeNull();
  });
});
