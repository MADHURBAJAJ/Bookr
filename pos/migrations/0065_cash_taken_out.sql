-- Cash taken out of the drawer (owner, 2 Dec 2026): to the owner, the safe or the bank, with who took it. Not an expense,
-- so it stays out of the expense totals. SQLite cannot change a CHECK in place, so cash_entries is rebuilt with the same
-- rows, indexes and freeze triggers.
PRAGMA defer_foreign_keys = true;
CREATE TABLE cash_entries_new (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  dir          TEXT NOT NULL CHECK (dir IN ('in', 'out', 'none')),
  kind         TEXT NOT NULL CHECK (kind IN ('money_added', 'other_income', 'staff_back', 'deposit', 'expense', 'staff_advance', 'taken_out', 'deposit_back', 'deposit_used')),
  head         TEXT,
  person       TEXT,
  amount_paise INTEGER NOT NULL CHECK (typeof(amount_paise) = 'integer' AND amount_paise > 0),
  note         TEXT,
  ref_id       TEXT REFERENCES cash_entries_new(id),
  drawer_id    TEXT,
  shift_day    TEXT NOT NULL,
  by_staff     TEXT REFERENCES staff(id) ON DELETE SET NULL,
  approved_by  TEXT REFERENCES staff(id) ON DELETE SET NULL,
  at           INTEGER NOT NULL,
  CHECK ((kind = 'expense') = (head IS NOT NULL)),
  CHECK ((kind IN ('deposit_back', 'deposit_used')) = (ref_id IS NOT NULL)),
  CHECK (kind <> 'taken_out' OR person IS NOT NULL),
  CHECK (dir = CASE WHEN kind IN ('money_added', 'other_income', 'staff_back', 'deposit') THEN 'in' WHEN kind = 'deposit_used' THEN 'none' ELSE 'out' END)
);
INSERT INTO cash_entries_new (id, business_id, dir, kind, head, person, amount_paise, note, ref_id, drawer_id, shift_day, by_staff, approved_by, at)
  SELECT id, business_id, dir, kind, head, person, amount_paise, note, ref_id, drawer_id, shift_day, by_staff, approved_by, at FROM cash_entries;
DROP TABLE cash_entries;
ALTER TABLE cash_entries_new RENAME TO cash_entries;
CREATE INDEX cash_entries_day_idx ON cash_entries (business_id, shift_day);
CREATE INDEX cash_entries_at_idx ON cash_entries (business_id, at);
CREATE TRIGGER cash_entries_frozen
BEFORE UPDATE ON cash_entries
BEGIN
  SELECT RAISE(ABORT, 'cash_entry_frozen');
END;
CREATE TRIGGER cash_entries_no_delete
BEFORE DELETE ON cash_entries
BEGIN
  SELECT RAISE(ABORT, 'cash_entry_frozen');
END;
