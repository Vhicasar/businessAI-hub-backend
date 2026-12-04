-- CreateEnum
CREATE TYPE "PlanVisibility" AS ENUM ('PUBLIC', 'PRIVATE');

-- AlterTable
--
-- Every existing plan stays visible to everyone. `isPublic` keeps its current
-- meaning (self-serve checkout vs "contact sales"), so the Enterprise plan
-- behaves exactly as it did before this migration: listed, priced as custom,
-- not buyable. Nothing becomes private until somebody chooses it.
ALTER TABLE "Plan" ADD COLUMN "visibility" "PlanVisibility" NOT NULL DEFAULT 'PUBLIC';

-- CreateTable
CREATE TABLE "PlanAudience" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "note" TEXT,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlanAudience_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlanAudience_planId_organizationId_key" ON "PlanAudience"("planId", "organizationId");

-- CreateIndex
CREATE INDEX "PlanAudience_organizationId_idx" ON "PlanAudience"("organizationId");

-- AddForeignKey
ALTER TABLE "PlanAudience" ADD CONSTRAINT "PlanAudience_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanAudience" ADD CONSTRAINT "PlanAudience_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
