-- CreateTable
CREATE TABLE "RevokedDeviceToken" (
    "jti" TEXT NOT NULL,
    "revokedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RevokedDeviceToken_pkey" PRIMARY KEY ("jti")
);

