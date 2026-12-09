// Dynamic Free Agency — the numbers to tune (spec §18).
//
// One global set, edited by the Super Admin on the Player Agent page (like
// the salary cap settings). Commissioners can't tune the agent per league.
// Stored as JSON on PlayerAgentSettings.tuning; anything missing falls back
// to the spec's starting value, so adding a number never needs a migration.

import {
  DEFAULT_ODDS,
  DEFAULT_HIDDEN_RANGES,
  type OddsTable,
  type HiddenRanges,
} from './agent';
import { DEFAULT_TEMPERATURE, type TemperatureBands } from './ask';
import { DEFAULT_SCORING, type ScoringTable } from './scoring';

export type AgeBands = {
  /** 31–33: −10% */
  midAge: number;
  midPct: number;
  /** 34+: −20% */
  oldAge: number;
  oldPct: number;
};

export const DEFAULT_AGE_BANDS: AgeBands = {
  midAge: 31,
  midPct: -10,
  oldAge: 34,
  oldPct: -20,
};

export type Tuning = {
  temperature: TemperatureBands;
  age: AgeBands;
  hidden: HiddenRanges;
  odds: OddsTable;
  scoring: ScoringTable;
  /** Share of leaks that are real (70 → 70% real, 30% fake). */
  leakRealPct: number;
  /** Asking range width, % of the ask (about 20). */
  rangeWidthPct: number;
};

export const DEFAULT_TUNING: Tuning = {
  temperature: DEFAULT_TEMPERATURE,
  age: DEFAULT_AGE_BANDS,
  hidden: DEFAULT_HIDDEN_RANGES,
  odds: DEFAULT_ODDS,
  scoring: DEFAULT_SCORING,
  leakRealPct: 70,
  rangeWidthPct: 20,
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Deep-merges what was stored over the defaults (arrays replace whole). */
function merge<T>(base: T, over: unknown): T {
  if (!isObj(over) || !isObj(base)) {
    return (over === undefined || over === null ? base : over) as T;
  }
  const out: Json = { ...(base as Json) };
  for (const [k, v] of Object.entries(over)) {
    if (!(k in out)) continue; // unknown keys are dropped
    out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v;
  }
  return out as T;
}

export const readTuning = (stored: unknown): Tuning =>
  merge(DEFAULT_TUNING, stored);

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

/** Everything wrong with a tuning, as sentences. Empty when it's usable. */
export function tuningProblems(t: Tuning): string[] {
  const p: string[] = [];
  const check = (ok: boolean, msg: string) => {
    if (!ok) p.push(msg);
  };
  const T = t.temperature;
  check(
    [T.hotRatio, T.coldRatio, T.hotPct, T.coldPct].every(num),
    'Market temperature: every value must be a number.',
  );
  check(
    T.hotRatio > T.coldRatio && T.coldRatio > 0,
    'Market temperature: the hot ratio must be above the cold ratio, and both above 0.',
  );
  check(
    T.hotPct >= 0 && T.hotPct <= 50,
    'Market temperature: the hot adjustment must be 0–50%.',
  );
  check(
    T.coldPct <= 0 && T.coldPct >= -50,
    'Market temperature: the cold adjustment must be 0 to −50%.',
  );

  const A = t.age;
  check(
    [A.midAge, A.midPct, A.oldAge, A.oldPct].every(num),
    'Age adjustments: every value must be a number.',
  );
  check(
    A.oldAge > A.midAge,
    'Age adjustments: the older age must be above the middle age.',
  );
  check(
    A.midPct <= 0 && A.oldPct <= 0 && A.oldPct >= -60,
    'Age adjustments must be 0 or below (no lower than −60%).',
  );

  const H = t.hidden;
  check(
    H.floorLowPct >= 50 &&
      H.floorLowPct <= H.floorHighPct &&
      H.floorHighPct <= 100,
    'Floor start: low must be 50–100% and not above high.',
  );
  check(
    Number.isInteger(H.patienceMinDays) &&
      Number.isInteger(H.patienceMaxDays) &&
      H.patienceMinDays >= 0 &&
      H.patienceMinDays <= H.patienceMaxDays &&
      H.patienceMaxDays <= 14,
    'Patience: whole days, 0–14, min not above max.',
  );

  for (const [band, odds] of [
    ['Under 31', t.odds.under31],
    ['31–33', t.odds.age31to33],
    ['34+', t.odds.age34plus],
  ] as const) {
    const values = Object.values(odds);
    const sum = values.reduce((s, v) => s + v, 0);
    check(
      values.every((v) => num(v) && v >= 0),
      `Motivation odds ${band}: no negative values.`,
    );
    check(
      Math.abs(sum - 100) < 0.001,
      `Motivation odds ${band}: must add up to 100% (now ${sum}%).`,
    );
  }
  const L = t.odds.loyalByTenure;
  check(
    Array.isArray(L) &&
      L.length === 3 &&
      L.every((v) => num(v) && v >= 0 && v <= 100),
    'Loyal by tenure: three percentages, 0–100.',
  );

  const S = t.scoring;
  check(
    [
      S.yearShortPct,
      S.yearExtraPct,
      S.playerOptionPct,
      S.teamOptionOrPartialPct,
      S.homeTeamPct,
      S.burnedBridgePct,
      S.twoWayExtraYearPct,
    ].every((v) => num(v) && Math.abs(v) <= 50),
    'Scoring adjustments: every value must be a number between −50% and 50%.',
  );
  check(
    Array.isArray(S.loyalHomePct) &&
      S.loyalHomePct.length === 3 &&
      S.loyalHomePct.every((v) => num(v) && Math.abs(v) <= 50),
    'Loyal home bonus: three percentages.',
  );
  for (const [m, tiers] of Object.entries(S.tierByMotivation)) {
    check(
      Object.values(tiers).every((v) => num(v) && Math.abs(v) <= 50),
      `Team tier bonus (${m}): numbers between −50% and 50%.`,
    );
  }

  check(
    num(t.leakRealPct) && t.leakRealPct >= 0 && t.leakRealPct <= 100,
    'Real/fake leak mix: 0–100% real.',
  );
  check(
    num(t.rangeWidthPct) && t.rangeWidthPct >= 5 && t.rangeWidthPct <= 50,
    'Asking range width: 5–50%.',
  );
  return p;
}
