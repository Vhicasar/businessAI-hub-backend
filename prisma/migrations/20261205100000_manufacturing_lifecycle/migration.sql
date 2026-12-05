-- Recipe and production-order lifecycle.
--
-- Additive only: every column is nullable and every index is created
-- concurrently-safe (plain CREATE INDEX IF NOT EXISTS), so applying this on a
-- live database cannot fail on existing rows. The container runs
-- `prisma migrate deploy` before the server starts, so a migration that cannot
-- apply stops the service booting — nothing here can.

-- BillOfMaterial: archive is now distinct from delete, and a revision chain.
ALTER TABLE "BillOfMaterial" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
ALTER TABLE "BillOfMaterial" ADD COLUMN IF NOT EXISTS "archivedByUserId" TEXT;
ALTER TABLE "BillOfMaterial" ADD COLUMN IF NOT EXISTS "replacedByBomId" TEXT;

-- Backfill: recipes already sitting at ARCHIVED get an archive timestamp so the
-- new "hide archived by default" filters and orderings have something to read.
-- `updatedAt` is the closest honest answer to when it happened; inventing now()
-- would claim every historical recipe was archived at deploy time.
UPDATE "BillOfMaterial"
   SET "archivedAt" = "updatedAt"
 WHERE "status" = 'ARCHIVED' AND "archivedAt" IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'BillOfMaterial_replacedByBomId_fkey'
  ) THEN
    ALTER TABLE "BillOfMaterial"
      ADD CONSTRAINT "BillOfMaterial_replacedByBomId_fkey"
      FOREIGN KEY ("replacedByBomId") REFERENCES "BillOfMaterial"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- ProductionOrder: the recipe version it was raised against, plus archive and
-- soft-delete provenance.
ALTER TABLE "ProductionOrder" ADD COLUMN IF NOT EXISTS "bomVersion" INTEGER;
ALTER TABLE "ProductionOrder" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
ALTER TABLE "ProductionOrder" ADD COLUMN IF NOT EXISTS "archivedByUserId" TEXT;
ALTER TABLE "ProductionOrder" ADD COLUMN IF NOT EXISTS "deletedByUserId" TEXT;
ALTER TABLE "ProductionOrder" ADD COLUMN IF NOT EXISTS "deletionReason" TEXT;

-- Backfill the version from the recipe each existing order still points at.
-- Orders raised before this shipped are the ones most likely to be audited, and
-- the answer is recoverable today because `bom.service.update` has always
-- refused to edit an ACTIVE recipe in place.
UPDATE "ProductionOrder" o
   SET "bomVersion" = b."version"
  FROM "BillOfMaterial" b
 WHERE o."bomId" = b."id" AND o."bomVersion" IS NULL;

CREATE INDEX IF NOT EXISTS "ProductionOrder_organizationId_deletedAt_archivedAt_created_idx"
  ON "ProductionOrder" ("organizationId", "deletedAt", "archivedAt", "createdAt");
