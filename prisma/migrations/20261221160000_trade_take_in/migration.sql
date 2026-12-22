-- CreateEnum
CREATE TYPE "TradeTakeIn" AS ENUM ('nonTaxpayerMle', 'roomException', 'biAnnual', 'disabledPlayer');

-- AlterTable
ALTER TABLE "TradeAsset" ADD COLUMN     "takeInDpeId" INTEGER,
ADD COLUMN     "takeInWith" "TradeTakeIn";

-- CreateTable
CREATE TABLE "SalaryExceptionTradeUse" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "kind" "TradeTakeIn" NOT NULL,
    "amount" INTEGER NOT NULL,
    "leaguePlayerId" INTEGER,
    "tradeId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalaryExceptionTradeUse_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SalaryExceptionTradeUse_leagueId_teamId_seasonStartYear_idx" ON "SalaryExceptionTradeUse"("leagueId", "teamId", "seasonStartYear");

-- AddForeignKey
ALTER TABLE "SalaryExceptionTradeUse" ADD CONSTRAINT "SalaryExceptionTradeUse_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "Trade"("id") ON DELETE CASCADE ON UPDATE CASCADE;

