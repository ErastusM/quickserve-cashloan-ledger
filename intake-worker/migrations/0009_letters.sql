-- Letters of demand sent to overdue clients. The letter itself (HTML) is in
-- R2 at letters/<id>.html; the client opens it with a private link whose
-- token is stored only as a hash. viewed_at is set the first time it's opened.
CREATE TABLE letters (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  r2_key TEXT NOT NULL,
  loan_ref TEXT NOT NULL,
  client_name TEXT,
  amount_cents INTEGER,
  pay_by TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  viewed_at TEXT
);
CREATE INDEX letters_loan ON letters (loan_ref, created_at);
