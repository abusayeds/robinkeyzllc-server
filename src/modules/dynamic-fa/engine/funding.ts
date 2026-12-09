// Dynamic Free Agency — funding and holds (spec §5), as pure functions.
//
// Every offer is paid for by one source. Live offers hold what they would
// use, so a team can never have more promised out than it could sign.

import type { Funding } from './salary';

export type LiveHold = {
  offerId: number;
  leaguePlayerId: number;
  funding: Funding;
  groupId: number | null;
  year1: number;
  twoWay: boolean;
};

export type FundingPosition = {
  capRoom: number; // cap − payroll (agreed deals included), never below 0
  /** Exception amounts left, or null when the team can't use it. */
  exceptions: Partial<Record<Funding, number | null>>;
  /** Payroll without cap holds, for the aprons. */
  taxPayroll: number;
  /** Ceiling already in force, if any. */
  hardCap: number | null;
  firstApron: number;
  secondApron: number;
  openStandard: number; // roster spots left after agreed deals
  openTwoWay: number;
};

/** The holds for one funding source: groups hold their largest Year 1. */
export function heldBy(holds: LiveHold[], funding: Funding): number {
  const own = holds.filter((h) => h.funding === funding && !h.twoWay);
  const byGroup = new Map<string, number>();
  for (const h of own) {
    const key = h.groupId === null ? `o${h.offerId}` : `g${h.groupId}`;
    byGroup.set(key, Math.max(byGroup.get(key) ?? 0, h.year1));
  }
  return [...byGroup.values()].reduce((s, v) => s + v, 0);
}

const CAP_ROOM_EXCLUSIVE: Funding[] = ['nonTaxpayerMle', 'biAnnual'];

export type FundingCheck = {
  problems: string[];
  /** Offers the team must agree to withdraw (the other route), §5. */
  conflicting: number[];
  /** The hard cap this offer would buy, if any. */
  hardCapAt: 'firstApron' | 'secondApron' | null;
  ceiling: number | null;
};

/**
 * Checks one new or revised offer against the team's other live offers.
 * `replacing` is the offer being revised (its old hold doesn't count).
 */
export function checkFunding(input: {
  position: FundingPosition;
  holds: LiveHold[];
  offer: LiveHold;
  replacing?: number | null;
}): FundingCheck {
  const { position, offer } = input;
  const others = input.holds.filter(
    (h) => h.offerId !== offer.offerId && h.offerId !== input.replacing,
  );
  const problems: string[] = [];
  const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`;

  // Roster spot of the right type.
  if (offer.twoWay ? position.openTwoWay < 1 : position.openStandard < 1) {
    problems.push(
      offer.twoWay
        ? 'No open two-way spot.'
        : 'No open roster spot: agreed deals count against the roster.',
    );
  }

  // Cap room and the full MLE / BAE can't both be live (using room removes them).
  let conflicting: number[] = [];
  if (offer.funding === 'capSpace') {
    conflicting = others
      .filter((h) => CAP_ROOM_EXCLUSIVE.includes(h.funding))
      .map((h) => h.offerId);
  } else if (CAP_ROOM_EXCLUSIVE.includes(offer.funding)) {
    conflicting = others
      .filter((h) => h.funding === 'capSpace')
      .map((h) => h.offerId);
  }

  const remaining = others.filter((h) => !conflicting.includes(h.offerId));
  const all = [...remaining, offer];

  if (!offer.twoWay) {
    if (offer.funding === 'capSpace') {
      const held = heldBy(all, 'capSpace');
      if (held > position.capRoom) {
        problems.push(
          `Cap space: your live cap-space offers would hold ${money(held)} against ${money(position.capRoom)} of room.`,
        );
      }
    } else if (
      offer.funding === 'nonTaxpayerMle' ||
      offer.funding === 'taxpayerMle' ||
      offer.funding === 'roomMle' ||
      offer.funding === 'biAnnual'
    ) {
      const amount = position.exceptions[offer.funding];
      if (amount === null || amount === undefined) {
        problems.push('Your team can’t use this exception now.');
      } else {
        const held = heldBy(all, offer.funding);
        if (held > amount) {
          problems.push(
            `This exception has ${money(amount)} left; your live offers on it would hold ${money(held)}.`,
          );
        }
      }
    }
  }

  // Hard caps: the non-taxpayer MLE (and the BAE, and receiving a
  // sign-and-trade) cap the team at the first apron; the taxpayer MLE at the
  // second. An offer that would put the team over can't be sent.
  let hardCapAt: FundingCheck['hardCapAt'] = null;
  if (
    offer.funding === 'nonTaxpayerMle' ||
    offer.funding === 'biAnnual' ||
    offer.funding === 'signAndTrade'
  ) {
    hardCapAt = 'firstApron';
  } else if (offer.funding === 'taxpayerMle') {
    hardCapAt = 'secondApron';
  }
  const bought =
    hardCapAt === 'firstApron'
      ? position.firstApron
      : hardCapAt === 'secondApron'
        ? position.secondApron
        : null;
  const ceilings = [position.hardCap, bought].filter(
    (v): v is number => v !== null,
  );
  const ceiling = ceilings.length ? Math.min(...ceilings) : null;
  if (ceiling !== null && !offer.twoWay) {
    const after = position.taxPayroll + offer.year1;
    if (after > ceiling) {
      problems.push(
        `Hard cap: this would put your team ${money(after - ceiling)} over the ${money(ceiling)} ceiling.`,
      );
    }
  }

  return { problems, conflicting, hardCapAt, ceiling };
}

/**
 * §5: after a deal is agreed or signed (less room, a spent exception, a new
 * hard cap, a filled roster spot), the team's live offers that no longer
 * fit. Groups are kept in their priority order (1 first), then single offers
 * in the order they were made; the first unit that doesn't fit, and every
 * later one that doesn't, is released. Returns the offer ids to withdraw.
 */
export function offersThatNoLongerFit(input: {
  position: FundingPosition;
  holds: LiveHold[];
  /** groupId → priority (1 = highest). */
  groupPriority: Map<number, number>;
}): number[] {
  const { position } = input;
  const units = new Map<string, LiveHold[]>();
  for (const h of input.holds) {
    const key = h.groupId === null ? `o${h.offerId}` : `g${h.groupId}`;
    units.set(key, [...(units.get(key) ?? []), h]);
  }
  const order = (key: string, hs: LiveHold[]) =>
    key.startsWith('g')
      ? [0, input.groupPriority.get(hs[0].groupId!) ?? 9999, hs[0].offerId]
      : [1, 0, hs[0].offerId];
  const sorted = [...units.entries()].sort((a, b) => {
    const x = order(a[0], a[1]);
    const y = order(b[0], b[1]);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });

  const held = new Map<Funding, number>();
  let towardHardCap = 0;
  const release: number[] = [];
  for (const [, hs] of sorted) {
    const funding = hs[0].funding;
    const money = hs.filter((h) => !h.twoWay);
    const amount = Math.max(0, ...money.map((h) => h.year1));
    let fits = true;

    // A roster spot of the right type.
    if (money.length > 0 && position.openStandard < 1) fits = false;
    if (money.length < hs.length && position.openTwoWay < 1) fits = false;

    if (fits && money.length > 0) {
      const used = held.get(funding) ?? 0;
      if (funding === 'capSpace') {
        if (used + amount > position.capRoom) fits = false;
      } else if (
        funding === 'nonTaxpayerMle' ||
        funding === 'taxpayerMle' ||
        funding === 'roomMle' ||
        funding === 'biAnnual'
      ) {
        const left = position.exceptions[funding];
        if (left === null || left === undefined || used + amount > left)
          fits = false;
      }
      // Hard caps: the one in force, and the one this funding would buy.
      const bought =
        funding === 'nonTaxpayerMle' ||
        funding === 'biAnnual' ||
        funding === 'signAndTrade'
          ? position.firstApron
          : funding === 'taxpayerMle'
            ? position.secondApron
            : null;
      const ceilings = [position.hardCap, bought].filter(
        (v): v is number => v !== null,
      );
      if (ceilings.length) {
        const ceiling = Math.min(...ceilings);
        // Minimum offers hold nothing, but must still fit on their own.
        const before = funding === 'minimum' ? 0 : towardHardCap;
        if (position.taxPayroll + before + amount > ceiling) fits = false;
      }
    }

    if (!fits) {
      release.push(...hs.map((h) => h.offerId));
      continue;
    }
    if (money.length > 0) {
      held.set(funding, (held.get(funding) ?? 0) + amount);
      if (funding !== 'minimum') towardHardCap += amount;
    }
  }
  return release;
}

/** The most Year 1 a funding source allows (the "Use maximum" fill). */
export function fundingYear1Cap(
  funding: Funding,
  position: FundingPosition,
  holdsWithoutThis: LiveHold[],
  groupId: number | null,
): number | null {
  if (funding === 'capSpace') {
    const held = heldBy(
      holdsWithoutThis.filter(
        (h) => h.groupId === null || h.groupId !== groupId,
      ),
      'capSpace',
    );
    return Math.max(0, position.capRoom - held);
  }
  if (
    funding === 'nonTaxpayerMle' ||
    funding === 'taxpayerMle' ||
    funding === 'roomMle' ||
    funding === 'biAnnual'
  ) {
    const amount = position.exceptions[funding];
    if (amount === null || amount === undefined) return 0;
    const held = heldBy(
      holdsWithoutThis.filter(
        (h) => h.groupId === null || h.groupId !== groupId,
      ),
      funding,
    );
    return Math.max(0, amount - held);
  }
  return null; // Bird rights, minimum, sign-and-trade: limited elsewhere
}

/**
 * Early Bird and Non-Bird ceilings (NBA): Early Bird up to the greater of
 * 175% of his previous salary or 105% of the league average; Non-Bird up to
 * 120% of his previous salary (or 120% of the minimum).
 */
export function birdCeiling(input: {
  bird: 'full' | 'early' | 'none';
  previousSalary: number;
  averageSalary: number;
  minimum: number;
  max: number;
}): number {
  if (input.bird === 'full') return input.max;
  if (input.bird === 'early') {
    return Math.min(
      input.max,
      Math.round(
        Math.max(input.previousSalary * 1.75, input.averageSalary * 1.05),
      ),
    );
  }
  return Math.min(
    input.max,
    Math.round(Math.max(input.previousSalary, input.minimum) * 1.2),
  );
}
