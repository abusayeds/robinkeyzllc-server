import type { EffectiveCap } from './cap.service';
import {
  TIER,
  maxIncomingSalary,
  toolsFor,
  tradeExceptionUse,
} from './cap.tiers';

const cap = {
  isSet: true,
  salaryCap: 164_961_000,
  luxuryTax: 200_428_000,
  firstApron: 209_015_000,
  secondApron: 221_686_000,
  tradeAllowance: 250_000,
  bandCushion: 8_527_000,
  taxpayerMatchPct: 110,
  taxpayerMatchAddOn: 100_000,
  tradeExceptionAllowance: 250_000,
} as EffectiveCap;

// V5 — what a Repeat Taxpayer over the tax line loses, and what it keeps.
describe('Repeat Taxpayer restrictions (V5)', () => {
  it('matches at 100% between the tax line and the first apron', () => {
    const base = {
      outgoing: 10_000_000,
      tierAfter: TIER.luxuryTax,
      cap,
      capRoomBefore: -40_000_000,
      wasBelowCapBefore: false,
    };
    expect(maxIncomingSalary(base).limit).toBe(11_100_000);
    const repeater = maxIncomingSalary({ ...base, isRepeatTaxpayer: true });
    expect(repeater.limit).toBe(10_000_000);
    expect(repeater.ruleName).toBe('Repeat Taxpayer rule');
  });

  it('leaves matching alone under the tax line', () => {
    const limit = maxIncomingSalary({
      outgoing: 10_000_000,
      tierAfter: TIER.overCap,
      cap,
      capRoomBefore: -10_000_000,
      wasBelowCapBefore: false,
      isRepeatTaxpayer: true,
    }).limit;
    expect(limit).toBeGreaterThan(10_000_000);
  });

  it('blocks every MLE, the bi-annual and TPEs, but keeps aggregation', () => {
    const tools = toolsFor(TIER.luxuryTax, true);
    expect(tools.canUseNonTaxpayerMle).toBe(false);
    expect(tools.canUseTaxpayerMle).toBe(false);
    expect(tools.canUseBiAnnual).toBe(false);
    expect(tools.canUseTradeException).toBe(false);
    expect(tools.canAggregate).toBe(true);

    const apron = toolsFor(TIER.firstApron, true);
    expect(apron.canUseTaxpayerMle).toBe(false);
    expect(apron.canAggregate).toBe(true);
  });

  it('lifts everything once the team is under the tax line', () => {
    const tools = toolsFor(TIER.overCap, true);
    expect(tools.canUseNonTaxpayerMle).toBe(true);
    expect(tools.canUseBiAnnual).toBe(true);
    expect(tools.canUseTradeException).toBe(true);
    expect(tradeExceptionUse(TIER.overCap, true, cap, 5_000_000).allowed).toBe(
      true,
    );
  });

  it('refuses a trade exception over the tax line', () => {
    expect(
      tradeExceptionUse(TIER.luxuryTax, true, cap, 5_000_000).allowed,
    ).toBe(false);
  });
});
