BEGIN;

-- Business rule 201: operator manufacturer pin. When set, the value is the
-- effective Asset.manufacturer; discovery, projection and SNMP-identity writes
-- are re-asserted back to it by the Prisma extension in src/db.ts. See
-- Asset.manufacturerOverride in schema.prisma.
ALTER TABLE "assets" ADD COLUMN "manufacturerOverride" TEXT;

COMMIT;
