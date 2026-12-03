BEGIN;

-- A spreadsheet of assets attached to an AI assistant turn (business rule 205).
-- One row per uploaded sheet: the parsed cells, the identifier-column mapping
-- and each row's match against the inventory. Deleted with its message, so
-- conversation retention, /clear and delete need nothing extra.
CREATE TABLE "assistant_sheets" (
    "id"        TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "fileName"  TEXT NOT NULL,
    "sheetName" TEXT,
    "columns"   JSONB NOT NULL,
    "rows"      JSONB NOT NULL,
    "rowCount"  INTEGER NOT NULL,
    "mapping"   JSONB NOT NULL DEFAULT '{}',
    "results"   JSONB NOT NULL DEFAULT '[]',
    "summary"   JSONB NOT NULL DEFAULT '{}',
    "matchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistant_sheets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "assistant_sheets_messageId_idx" ON "assistant_sheets"("messageId");

ALTER TABLE "assistant_sheets"
    ADD CONSTRAINT "assistant_sheets_messageId_fkey"
    FOREIGN KEY ("messageId") REFERENCES "assistant_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
