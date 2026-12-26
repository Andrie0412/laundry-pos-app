-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'UserRole') THEN
    CREATE TYPE "UserRole" AS ENUM ('DEVELOPER', 'OWNER', 'ADMIN_CABANG', 'KASIR');
  END IF;
END $$;

-- CreateTable Owner
CREATE TABLE IF NOT EXISTS "Owner" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "maxBranches" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Owner_pkey" PRIMARY KEY ("id")
);

-- AlterTable Tenant
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "ownerId" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "logoUrl" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable User
CREATE TABLE IF NOT EXISTS "User" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "fullName" TEXT NOT NULL,
  "phone" TEXT,
  "role" "UserRole" NOT NULL,
  "ownerId" TEXT,
  "tenantId" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- AlterTable Service & PaymentMethod (per cabang)
ALTER TABLE "Service" ADD COLUMN IF NOT EXISTS "tenantId" TEXT;
ALTER TABLE "PaymentMethod" ADD COLUMN IF NOT EXISTS "tenantId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "User_email_key" ON "User"("email");
CREATE INDEX IF NOT EXISTS "Tenant_ownerId_idx" ON "Tenant"("ownerId");
CREATE INDEX IF NOT EXISTS "User_ownerId_idx" ON "User"("ownerId");
CREATE INDEX IF NOT EXISTS "User_tenantId_idx" ON "User"("tenantId");
CREATE INDEX IF NOT EXISTS "User_role_idx" ON "User"("role");
CREATE INDEX IF NOT EXISTS "Order_tenantId_receivedAt_idx" ON "Order"("tenantId", "receivedAt");
CREATE INDEX IF NOT EXISTS "Service_tenantId_idx" ON "Service"("tenantId");
CREATE INDEX IF NOT EXISTS "PaymentMethod_tenantId_idx" ON "PaymentMethod"("tenantId");

-- AddForeignKey safely
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Tenant_ownerId_fkey') THEN
    ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Owner"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'User_ownerId_fkey') THEN
    ALTER TABLE "User" ADD CONSTRAINT "User_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Owner"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'User_tenantId_fkey') THEN
    ALTER TABLE "User" ADD CONSTRAINT "User_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Service_tenantId_fkey') THEN
    ALTER TABLE "Service" ADD CONSTRAINT "Service_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentMethod_tenantId_fkey') THEN
    ALTER TABLE "PaymentMethod" ADD CONSTRAINT "PaymentMethod_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Assign existing data (WW9LY2) to Owner #1 without losing any existing rows
DO $$
DECLARE
  v_owner_id TEXT;
  v_tenant_id TEXT;
BEGIN
  SELECT "id" INTO v_owner_id FROM "Owner" ORDER BY "createdAt" ASC LIMIT 1;
  IF v_owner_id IS NULL THEN
    v_owner_id := gen_random_uuid()::text;
    INSERT INTO "Owner" ("id", "name", "maxBranches", "createdAt", "updatedAt")
    VALUES (v_owner_id, 'Family Laundry Group', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
  END IF;

  UPDATE "Tenant" SET "ownerId" = v_owner_id WHERE "ownerId" IS NULL;

  SELECT "id" INTO v_tenant_id FROM "Tenant" WHERE "storeCode" = 'WW9LY2' LIMIT 1;
  IF v_tenant_id IS NULL THEN
    SELECT "id" INTO v_tenant_id FROM "Tenant" ORDER BY "createdAt" ASC LIMIT 1;
  END IF;

  IF v_tenant_id IS NOT NULL THEN
    UPDATE "Service" SET "tenantId" = v_tenant_id WHERE "tenantId" IS NULL;
    UPDATE "PaymentMethod" SET "tenantId" = v_tenant_id WHERE "tenantId" IS NULL;
  END IF;
END $$;

-- Enable Row Level Security on all public tables (backend accesses strictly via Prisma)
ALTER TABLE "public"."Owner" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."Tenant" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."User" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."Order" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."Service" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."PaymentMethod" ENABLE ROW LEVEL SECURITY;
