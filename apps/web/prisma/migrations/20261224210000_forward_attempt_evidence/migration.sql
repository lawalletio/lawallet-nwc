-- What is known about each outgoing attempt of a forward: why it was not paid,
-- whether it may still settle, and when the wallet dates its own record of it.
ALTER TABLE "ProxyForwardAttempt"
  ADD COLUMN "unpaidProof" TEXT,
  ADD COLUMN "inDoubt" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "walletRecordAt" TIMESTAMP(3);

ALTER TABLE "RemoteWalletForwardAttempt"
  ADD COLUMN "unpaidProof" TEXT,
  ADD COLUMN "inDoubt" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "walletRecordAt" TIMESTAMP(3);

-- The legs an attempt pays. The batch it was made for can change afterwards.
ALTER TABLE "RemoteWalletForwardAttempt"
  ADD COLUMN "coveredLegIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
CREATE INDEX "RemoteWalletForwardAttempt_coveredLegIds_idx"
  ON "RemoteWalletForwardAttempt" USING GIN ("coveredLegIds");
