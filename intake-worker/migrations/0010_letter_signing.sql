-- Letters can need the client's signature (payment arrangements). The signed
-- copy is stored in R2 at letters/<id>-signed.html.
ALTER TABLE letters ADD COLUMN kind TEXT NOT NULL DEFAULT 'demand';
ALTER TABLE letters ADD COLUMN sign_required INTEGER NOT NULL DEFAULT 0;
ALTER TABLE letters ADD COLUMN signed_at TEXT;
ALTER TABLE letters ADD COLUMN signed_name TEXT;
ALTER TABLE letters ADD COLUMN signed_key TEXT;
