import { SignedVia, WaiverPriorityMode } from '@prisma/client';

/**
 * Rule 10.13 — waivers, as pure functions.
 *
 * A waived player goes through a waiver period. Claims are awarded by waiver
 * priority. The claiming team takes on his contract and must have cap room or
 * a usable exception. A claim clears the waiving team's dead money, because
 * the contract is no longer that team's to pay.
 */

/** What a claim checks, one rule at a time, so a refusal names every reason. */
export type ClaimCheck = { label: string; pass: boolean; detail?: string };

/** The routes a claim can pay with. */
export const CLAIM_ROUTES: SignedVia[] = [
  SignedVia.capSpace,
  SignedVia.nonTaxpayerMle,
  SignedVia.taxpayerMle,
  SignedVia.roomMle,
  SignedVia.biAnnualException,
  SignedVia.disabledPlayerException,
];

export const ROUTE_LABEL: Partial<Record<SignedVia, string>> = {
  capSpace: 'Cap room',
  nonTaxpayerMle: 'Non-Taxpayer MLE',
  taxpayerMle: 'Taxpayer MLE',
  roomMle: 'Room Exception',
  biAnnualException: 'Bi-Annual Exception',
  disabledPlayerException: 'Disabled Player Exception',
};

/** The exception key each route reads from the team's exception list. */
const EXCEPTION_KEY: Partial<Record<SignedVia, string>> = {
  nonTaxpayerMle: 'nonTaxpayerMle',
  taxpayerMle: 'taxpayerMle',
  roomMle: 'roomException',
  biAnnualException: 'biAnnual',
};

/**
 * Rule 2.8 — the order claims are awarded in, highest priority first.
 *
 * `reverseStandings` gives the worst record first, as the NBA does.
 * `custom` uses the commissioner's order; a team missing from it (added
 * after the order was set) goes after the listed teams, by reverse standings.
 */
export function priorityOrder(
  mode: WaiverPriorityMode,
  customOrder: number[],
  standingsBestFirst: number[],
): number[] {
  const reverse = [...standingsBestFirst].reverse();
  if (mode !== WaiverPriorityMode.custom || customOrder.length === 0) {
    return reverse;
  }
  const known = new Set(standingsBestFirst);
  const listed = customOrder.filter((id, index) => {
    return known.has(id) && customOrder.indexOf(id) === index;
  });
  const listedSet = new Set(listed);
  return [...listed, ...reverse.filter((id) => !listedSet.has(id))];
}

export type ClaimInput = {
  route: SignedVia;
  /** His salary this season: what the claiming team takes on now. */
  salary: number;
  /** Seasons left on his contract, this one included. */
  yearsLeft: number;
  isTwoWay: boolean;
  /** The claiming team is the one that waived him. */
  ownTeam: boolean;
};

export type ClaimTeam = {
  capIsSet: boolean;
  salaryCap: number;
  /** Team salary this season, cap holds included. */
  committed: number;
  capHolds: number;
  firstApron: number;
  secondApron: number;
  /** His minimum salary for his years of service. */
  minimumSalary: number;
  rosterCount: number;
  maxRosterSize: number;
  twoWayCount: number;
  maxTwoWay: number;
  exceptions: {
    key: string;
    label: string;
    amount: number;
    available: boolean;
  }[];
  /** The ceiling the team already carries this league year, if any. */
  hardCap: { amount: number; label: string } | null;
  /** Why a Disabled Player Exception can't take him; null when one can. */
  dpeProblem: string | null;
};

const money = (value: number) =>
  `$${Math.round(value).toLocaleString('en-US')}`;

/**
 * Judges one claim. Every rule is returned, passed or failed, so a team that
 * is both out of roster spots and short of room is told both at once.
 */
export function checkClaim(input: ClaimInput, team: ClaimTeam): ClaimCheck[] {
  const checks: ClaimCheck[] = [];

  checks.push({
    label: 'Not the team that waived him',
    pass: !input.ownTeam,
    detail: input.ownTeam
      ? 'A team cannot claim a player it waived.'
      : undefined,
  });

  if (input.isTwoWay) {
    const room = team.twoWayCount < team.maxTwoWay;
    checks.push({
      label: 'Two-way slot available',
      pass: room,
      detail: room
        ? `${team.twoWayCount} of ${team.maxTwoWay} used.`
        : `All ${team.maxTwoWay} two-way slots are taken.`,
    });
    // A two-way contract counts $0 against the cap, so no room is needed.
    return checks;
  }

  const spot = team.rosterCount < team.maxRosterSize;
  checks.push({
    label: 'Roster spot available',
    pass: spot,
    detail: spot
      ? `${team.rosterCount} of ${team.maxRosterSize} filled.`
      : `The roster is full at ${team.maxRosterSize}.`,
  });

  if (!team.capIsSet) {
    checks.push({
      label: 'Salary cap rules',
      pass: true,
      detail:
        'This league has no salary cap set, so nothing is checked against one.',
    });
    return checks;
  }

  const room = team.salaryCap - team.committed;

  if (input.route === SignedVia.capSpace) {
    // A minimum contract can be taken on over the cap, as with any minimum
    // signing; anything above it has to fit the room.
    const isMinimum = input.salary <= team.minimumSalary;
    const fits = input.salary <= room || isMinimum;
    checks.push({
      label: isMinimum ? 'Minimum salary' : 'Fits under the cap',
      pass: fits,
      detail: isMinimum
        ? `${money(input.salary)} is at or below his minimum salary, so no cap room is needed.`
        : fits
          ? `${money(input.salary)} against ${money(room)} of room.`
          : `${money(input.salary)} is more than the ${money(Math.max(0, room))} of room.`,
    });
  } else if (input.route === SignedVia.disabledPlayerException) {
    // Rule 9.10 — a Disabled Player Exception can claim a player in the final
    // year of his contract, for no more than the exception.
    const finalYear = input.yearsLeft <= 1;
    checks.push({
      label: 'Final year of his contract',
      pass: finalYear,
      detail: finalYear
        ? undefined
        : `Rule 9.10: a Disabled Player Exception can only claim a player in his final year; he has ${input.yearsLeft} left.`,
    });
    checks.push({
      label: 'Disabled Player Exception covers him',
      pass: team.dpeProblem === null,
      detail: team.dpeProblem ?? undefined,
    });
  } else {
    const key = EXCEPTION_KEY[input.route];
    const exception = team.exceptions.find((row) => row.key === key);
    const label = ROUTE_LABEL[input.route] ?? 'Exception';
    const usable = Boolean(exception?.available);
    checks.push({
      label: `${label} is available`,
      pass: usable,
      detail: usable
        ? undefined
        : `This team's tier does not allow the ${label} right now.`,
    });
    if (exception) {
      const covers = input.salary <= exception.amount;
      checks.push({
        label: `Salary fits the ${label}`,
        pass: covers,
        detail: covers
          ? `${money(input.salary)} of ${money(exception.amount)}.`
          : `${money(input.salary)} is more than the ${money(exception.amount)} exception.`,
      });
    }
  }

  // Rule 4.3 — a claim that pushes team salary over a capped apron is
  // blocked. Aprons are read without cap holds, as everywhere else.
  const salaryAfter = team.committed - team.capHolds + input.salary;
  const newCeiling = ceilingBought(input.route, team);
  const ceilings = [team.hardCap, newCeiling].filter(
    (row): row is { amount: number; label: string } => row !== null,
  );
  for (const ceiling of ceilings) {
    const under = salaryAfter <= ceiling.amount;
    checks.push({
      label: `Stays under the ${ceiling.label}`,
      pass: under,
      detail: under
        ? `${money(ceiling.amount - salaryAfter)} below it.`
        : `${money(salaryAfter - ceiling.amount)} over the ${money(ceiling.amount)} ${ceiling.label}.`,
    });
  }

  return checks;
}

/**
 * Rule 4.2 — the hard cap a claim's route buys, if any. Claiming with the
 * Non-Taxpayer MLE or the Bi-Annual hard-caps the team at the First Apron;
 * the Taxpayer MLE at the Second.
 */
export function ceilingBought(
  route: SignedVia,
  team: Pick<ClaimTeam, 'firstApron' | 'secondApron'>,
): { amount: number; label: string } | null {
  if (
    route === SignedVia.nonTaxpayerMle ||
    route === SignedVia.biAnnualException
  ) {
    return { amount: team.firstApron, label: 'First Apron hard cap' };
  }
  if (route === SignedVia.taxpayerMle) {
    return { amount: team.secondApron, label: 'Second Apron hard cap' };
  }
  return null;
}

export const claimIsLegal = (checks: ClaimCheck[]) =>
  checks.every((check) => check.pass);
