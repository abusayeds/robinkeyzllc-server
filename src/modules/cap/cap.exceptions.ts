import { Prisma, SignedVia, TradeTakeIn } from '@prisma/client';
import type { EffectiveCap } from './cap.service';
import type { Tools } from './cap.tiers';

/**
 * V6 5.2 — one ledger for a team's mid-level, room and bi-annual exceptions,
 * read by free agency, trades and the cap sheet, so all three show the same
 * balance. Signings spend them (by `signedVia`) and so does a trade that takes
 * a player in with one.
 */
export type ExceptionKind =
  | 'nonTaxpayerMle'
  | 'taxpayerMle'
  | 'roomMle'
  | 'biAnnual';

export type ExceptionUsage = {
  used: Record<ExceptionKind, number>;
  usedCapRoom: boolean;
};

/** The three forms of the mid-level: only one can be used per season. */
export const MLE_FORMS: ExceptionKind[] = [
  'nonTaxpayerMle',
  'taxpayerMle',
  'roomMle',
];

export const EXCEPTION_LABEL: Record<ExceptionKind, string> = {
  nonTaxpayerMle: 'Non-Taxpayer MLE',
  taxpayerMle: 'Taxpayer MLE',
  roomMle: 'Room MLE',
  biAnnual: 'Bi-Annual Exception',
};

const VIA_KIND: Partial<Record<SignedVia, ExceptionKind>> = {
  [SignedVia.nonTaxpayerMle]: 'nonTaxpayerMle',
  [SignedVia.taxpayerMle]: 'taxpayerMle',
  [SignedVia.roomMle]: 'roomMle',
  [SignedVia.biAnnualException]: 'biAnnual',
};

/** The ledger kind a trade take-in spends; a DPE has its own row instead. */
export const TAKE_IN_KIND: Record<TradeTakeIn, ExceptionKind | null> = {
  [TradeTakeIn.nonTaxpayerMle]: 'nonTaxpayerMle',
  [TradeTakeIn.roomException]: 'roomMle',
  [TradeTakeIn.biAnnual]: 'biAnnual',
  [TradeTakeIn.disabledPlayer]: null,
};

type Db = Pick<
  Prisma.TransactionClient,
  'contract' | 'salaryExceptionTradeUse'
>;

/** What this league year's signings and trades took off each exception. */
export async function exceptionUsage(
  db: Db,
  leagueId: number,
  teamId: number,
  seasonStartYear: number,
): Promise<ExceptionUsage> {
  const [signed, traded] = await Promise.all([
    db.contract.findMany({
      where: {
        leagueId,
        teamId,
        signedSeasonStartYear: seasonStartYear,
        source: 'signing',
      },
      select: {
        signedVia: true,
        years: { where: { seasonStartYear }, select: { salary: true } },
      },
    }),
    db.salaryExceptionTradeUse.findMany({
      where: { leagueId, teamId, seasonStartYear },
      select: { kind: true, amount: true },
    }),
  ]);

  const used: Record<ExceptionKind, number> = {
    nonTaxpayerMle: 0,
    taxpayerMle: 0,
    roomMle: 0,
    biAnnual: 0,
  };
  for (const row of signed) {
    const kind = VIA_KIND[row.signedVia];
    if (kind) used[kind] += row.years[0]?.salary ?? 0;
  }
  for (const row of traded) {
    const kind = TAKE_IN_KIND[row.kind];
    if (kind) used[kind] += row.amount;
  }
  return {
    used,
    usedCapRoom: signed.some((row) => row.signedVia === SignedVia.capSpace),
  };
}

/** Why an exception can't be used, or null when it can. */
/** The tier tool behind each exception. */
const TOOL_OF: Partial<Record<ExceptionKind, keyof Tools>> = {
  nonTaxpayerMle: 'canUseNonTaxpayerMle',
  taxpayerMle: 'canUseTaxpayerMle',
  biAnnual: 'canUseBiAnnual',
};

export function exceptionBlock(
  kind: ExceptionKind,
  tools: Tools,
  usage: ExceptionUsage,
): string | null {
  const otherForm = MLE_FORMS.find(
    (form) => form !== kind && usage.used[form] > 0,
  );
  if (MLE_FORMS.includes(kind) && otherForm) {
    return `Only one form of mid-level can be used per season, and the ${EXCEPTION_LABEL[otherForm]} has been used.`;
  }
  // Under the cap, a team signs with cap room (or the Room MLE) instead.
  if (kind !== 'roomMle' && tools.canUseRoomException) {
    return `A team under the cap uses cap room or the Room MLE, not the ${EXCEPTION_LABEL[kind]}.`;
  }
  // V6 5.4 — one its tier allows, taken away by the Repeat Taxpayer rule.
  const tool = TOOL_OF[kind];
  if (tool && tools.lostToRepeater?.includes(tool)) {
    return `A Repeat Taxpayer over the tax line can't use the ${EXCEPTION_LABEL[kind]}.`;
  }
  switch (kind) {
    case 'roomMle':
      return tools.canUseRoomException || usage.usedCapRoom
        ? null
        : 'The Room MLE is only for teams under the cap.';
    case 'nonTaxpayerMle':
      if (usage.usedCapRoom)
        return 'This team used cap room this season, which gives up the Non-Taxpayer MLE.';
      return tools.canUseNonTaxpayerMle
        ? null
        : 'The Non-Taxpayer MLE is only for teams under the first apron.';
    case 'taxpayerMle':
      if (usage.usedCapRoom)
        return 'This team used cap room this season, which gives up the Taxpayer MLE.';
      return tools.canUseTaxpayerMle
        ? null
        : 'A team over the second apron has no mid-level to use.';
    case 'biAnnual':
      if (usage.usedCapRoom)
        return 'This team used cap room this season, which gives up the Bi-Annual Exception.';
      return tools.canUseBiAnnual
        ? null
        : 'The Bi-Annual Exception is only for teams under the first apron.';
  }
}

export function exceptionAmount(kind: ExceptionKind, cap: EffectiveCap) {
  switch (kind) {
    case 'nonTaxpayerMle':
      return cap.nonTaxpayerMle;
    case 'taxpayerMle':
      return cap.taxpayerMle;
    case 'roomMle':
      return cap.roomException;
    case 'biAnnual':
      return cap.biAnnualException;
  }
}

/** What is left on each exception, or null where it can't be used. */
export function exceptionsLeft(
  cap: EffectiveCap,
  tools: Tools,
  usage: ExceptionUsage,
): Record<ExceptionKind, number | null> {
  const left = (kind: ExceptionKind) =>
    exceptionBlock(kind, tools, usage)
      ? null
      : Math.max(0, exceptionAmount(kind, cap) - usage.used[kind]);
  return {
    nonTaxpayerMle: left('nonTaxpayerMle'),
    taxpayerMle: left('taxpayerMle'),
    roomMle: left('roomMle'),
    biAnnual: left('biAnnual'),
  };
}
