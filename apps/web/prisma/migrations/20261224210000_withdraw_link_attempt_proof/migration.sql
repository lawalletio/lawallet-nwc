-- AlterTable
ALTER TABLE "WithdrawLinkAttempt" ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "preimage" TEXT;
