import { DpeStatus } from '@prisma/client';

/**
 * V6 Part 4 / Rules 9.7-9.12 — the Disabled Player Exception, as plain
 * functions so the rules can be tested without a database.
 */

/** Rule 9.9 — the lesser of 50% of his salary or the Non-Taxpayer MLE. */
export function dpeAmount(playerSalary: number, nonTaxpayerMle: number) {
  return Math.min(Math.round(playerSalary * 0.5), nonTaxpayerMle);
}

/**
 * Whether the injury feed says he is out. The rule needs him out for the rest
 * of the regular season; the feed says "Out" both for a week and for the
 * year, so this only decides whether a team may ask. The commissioner judges
 * whether the injury is season-ending.
 */
export const isOut = (status: string | null | undefined) =>
  !!status && /^out\b/i.test(status.trim());

export type DpeRequestView = {
  status: DpeStatus;
  injuryDate: Date;
};

export type ActionState =
  | { state: 'shown'; reason?: string }
  | { state: 'disabled'; reason: string }
  | { state: 'hidden'; reason?: string };

/**
 * V6 3.8 — whether "Apply for Disabled Player Exception" shows for a player.
 *
 * Shows for a player on a standard contract who is out, from the start of the
 * league year until the application deadline. Greyed out after the deadline
 * and while a request is waiting. Hidden for two-way players and once an
 * exception has been granted for him this season.
 */
export function dpeRequestState(input: {
  onStandardContract: boolean;
  isTwoWay: boolean;
  injuryStatus: string | null;
  requests: DpeRequestView[];
  windowOpen: boolean;
  deadlineLabel: string;
}): ActionState {
  if (input.isTwoWay || !input.onStandardContract) return { state: 'hidden' };
  if (input.requests.some((r) => r.status === DpeStatus.approved)) {
    return { state: 'hidden', reason: 'An exception was already granted.' };
  }
  if (!isOut(input.injuryStatus)) return { state: 'hidden' };
  if (input.requests.some((r) => r.status === DpeStatus.pending)) {
    return { state: 'disabled', reason: 'Request pending' };
  }
  if (!input.windowOpen) {
    return {
      state: 'disabled',
      reason: `Applications closed on ${input.deadlineLabel}`,
    };
  }
  return { state: 'shown' };
}

/**
 * After a denial a team may ask again for the same player only for a new
 * injury: one that happened after the injury it was denied for.
 * Returns the reason it is refused, or null when the request may go ahead.
 */
export function repeatRequestProblem(
  injuryDate: Date,
  requests: DpeRequestView[],
): string | null {
  if (requests.some((r) => r.status === DpeStatus.pending)) {
    return 'A request for this player is already waiting on the commissioner.';
  }
  if (requests.some((r) => r.status === DpeStatus.approved)) {
    return 'An exception has already been granted for this player this season.';
  }
  const denied = requests
    .filter((r) => r.status === DpeStatus.denied)
    .map((r) => r.injuryDate.getTime());
  if (denied.length > 0 && injuryDate.getTime() <= Math.max(...denied)) {
    return 'A request for this player was denied. You can ask again only for a new injury, one that happened after the injury that was denied.';
  }
  return null;
}

/**
 * Rule 9.10/9.11 — whether an approved exception can pay for this signing.
 * A one-year contract whose salary fits inside the exception, before it
 * expires, and only if it has not been used.
 */
export function dpeSigningProblem(
  exception: { amount: number; expiresAt: Date | null; usedAt: Date | null },
  offer: { years: number; firstYearSalary: number },
  now = new Date(),
): string | null {
  if (exception.usedAt) return 'This Disabled Player Exception has been used.';
  if (exception.expiresAt && now > exception.expiresAt) {
    return 'This Disabled Player Exception has expired.';
  }
  if (offer.years !== 1) {
    return 'A Disabled Player Exception signs a player to a one-year contract only.';
  }
  if (offer.firstYearSalary > exception.amount) {
    return `The salary is more than the $${exception.amount.toLocaleString('en-US')} exception.`;
  }
  return null;
}
