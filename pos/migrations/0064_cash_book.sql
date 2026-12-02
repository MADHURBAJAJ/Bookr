-- The Cash book (owner, 2 Dec 2026): cash into and out of the drawer that is not a bill or a receipt, recorded on one page
-- with the drawer's handovers and counts. In: money added from owner, other income (counted as money taken that day),
-- staff paid back, a deposit or advance from someone (held until given back or used). Out: an expense under a head, a
-- staff advance, and a held deposit given back (a manager approves). "Used" closes a held deposit with no cash moving.
-- Rows are only added. Each goes to Bookr (outbox kind 'cash_entry').
CREATE TABLE cash_entries (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  dir          TEXT NOT NULL CHECK (dir IN ('in', 'out', 'none')),
  kind         TEXT NOT NULL CHECK (kind IN ('money_added', 'other_income', 'staff_back', 'deposit', 'expense', 'staff_advance', 'deposit_back', 'deposit_used')),
  head         TEXT,
  person       TEXT,
  amount_paise INTEGER NOT NULL CHECK (typeof(amount_paise) = 'integer' AND amount_paise > 0),
  note         TEXT,
  ref_id       TEXT REFERENCES cash_entries(id),
  drawer_id    TEXT,
  shift_day    TEXT NOT NULL,
  by_staff     TEXT REFERENCES staff(id) ON DELETE SET NULL,
  approved_by  TEXT REFERENCES staff(id) ON DELETE SET NULL,
  at           INTEGER NOT NULL,
  CHECK ((kind = 'expense') = (head IS NOT NULL)),
  CHECK ((kind IN ('deposit_back', 'deposit_used')) = (ref_id IS NOT NULL)),
  CHECK (dir = CASE WHEN kind IN ('money_added', 'other_income', 'staff_back', 'deposit') THEN 'in' WHEN kind = 'deposit_used' THEN 'none' ELSE 'out' END)
);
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

-- Expense heads: five to start (Groceries, Gas, Maintenance, Transport, Other); anyone using the Cash book adds more.
CREATE TABLE expense_heads (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
  hidden      INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT REFERENCES staff(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX expense_heads_name ON expense_heads (business_id, lower(trim(name)));

-- The new message kind. SQLite cannot change a CHECK in place, so the outbox is rebuilt with the same rows (as in 0059).
CREATE TABLE outbox_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed', 'booking_advance', 'cash_entry')),
  body        TEXT NOT NULL CHECK (json_valid(body)),
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
);
INSERT INTO outbox_new SELECT id, business_id, kind, body, created_at, sent_at, attempts, last_error FROM outbox;
DROP TABLE outbox;
ALTER TABLE outbox_new RENAME TO outbox;
CREATE INDEX outbox_pending_idx ON outbox (business_id, sent_at);
