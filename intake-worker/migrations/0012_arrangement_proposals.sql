-- Payment arrangements the client proposes: QuickServe sends the debt, the
-- client enters their own payment dates and amounts on the letter link and
-- signs, and the arrangement is in force only once QuickServe accepts it.
ALTER TABLE letters ADD COLUMN client_plan INTEGER NOT NULL DEFAULT 0;
ALTER TABLE letters ADD COLUMN plan_terms TEXT;      -- JSON: principal_cents, charges_cents
ALTER TABLE letters ADD COLUMN proposal TEXT;        -- JSON: the client's instalments
ALTER TABLE letters ADD COLUMN decision TEXT;        -- accepted | declined
ALTER TABLE letters ADD COLUMN decided_at TEXT;
ALTER TABLE letters ADD COLUMN decided_by TEXT;
ALTER TABLE letters ADD COLUMN decision_note TEXT;
