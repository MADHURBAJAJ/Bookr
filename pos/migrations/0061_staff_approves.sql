-- What a cashier or captain may approve with their own PIN (owner, 1 Dec 2026): a night cashier closes the day before the
-- manager comes, so the owner ticks, person by person, steps that otherwise need a manager's PIN. JSON:
-- {"keys": {"bill_void": {"capPaise": 200000}, "kot_line": {}}, "nightOnly": true}. NULL: none (managers and owners approve
-- everything, as before). Every approval made this way is in the audit log and on the Daily check.
ALTER TABLE staff ADD COLUMN approves TEXT;
