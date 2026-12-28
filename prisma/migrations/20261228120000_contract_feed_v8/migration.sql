-- AlterEnum
ALTER TYPE "SyncJob" ADD VALUE 'contracts';

-- AlterTable
ALTER TABLE "LeagueContractReference" ADD COLUMN     "contractType" "ContractType" NOT NULL DEFAULT 'standard';

-- AlterTable
ALTER TABLE "PlayerContractReference" ADD COLUMN     "contractType" "ContractType" NOT NULL DEFAULT 'standard';

