-- CreateTable
CREATE TABLE "WithdrawLinkAttempt" (
    "paymentHash" TEXT NOT NULL,
    "linkId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WithdrawLinkAttempt_pkey" PRIMARY KEY ("paymentHash")
);

-- CreateIndex
CREATE INDEX "WithdrawLinkAttempt_linkId_idx" ON "WithdrawLinkAttempt"("linkId");

-- AddForeignKey
ALTER TABLE "WithdrawLinkAttempt" ADD CONSTRAINT "WithdrawLinkAttempt_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "WithdrawLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;
