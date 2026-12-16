-- Operations Policy 2027: applicants connected to the business. The applicant
-- declares it on the form (connected_declared); staff flag it (connected_to:
-- owner, staff:<email>, member or other) so the connected person can't decide it.
ALTER TABLE applications ADD COLUMN connected_declared TEXT;
ALTER TABLE applications ADD COLUMN connected_to TEXT;
ALTER TABLE applications ADD COLUMN connected_relationship TEXT;
ALTER TABLE applications ADD COLUMN connected_by TEXT;
ALTER TABLE applications ADD COLUMN connected_at TEXT;
