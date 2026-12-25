-- AlterTable
ALTER TABLE "WithdrawLinkAttempt" ADD COLUMN     "notSent" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "preimage" TEXT;
