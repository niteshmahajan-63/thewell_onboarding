-- AlterTable
ALTER TABLE "stripe_payments" ADD COLUMN     "surcharge_amount" DECIMAL(10,2),
ADD COLUMN     "yeeld_transaction_id" TEXT;
