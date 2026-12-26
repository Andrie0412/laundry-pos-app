-- AlterTable
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "itemsJson" TEXT;

-- AlterTable
ALTER TABLE "PaymentMethod" ADD COLUMN IF NOT EXISTS "qrisImage" TEXT;
