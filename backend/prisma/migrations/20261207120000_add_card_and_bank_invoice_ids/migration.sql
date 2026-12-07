-- AlterTable
ALTER TABLE "stripe_payments" ADD COLUMN     "bank_invoice_id" TEXT,
ADD COLUMN     "card_invoice_id" TEXT;
