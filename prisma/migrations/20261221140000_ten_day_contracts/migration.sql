-- AlterEnum
ALTER TYPE "CalendarKey" ADD VALUE 'tenDayContractsOpen';

-- AlterEnum
ALTER TYPE "ContractType" ADD VALUE 'tenDay';

-- AlterEnum
ALTER TYPE "DeadMoneyKind" ADD VALUE 'tenDay';

-- AlterTable
ALTER TABLE "Contract" ADD COLUMN     "endsAt" TIMESTAMP(3);

