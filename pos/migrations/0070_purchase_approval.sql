-- Approve a purchase bill (owner, 3 Dec 2026): stock still goes in when a bill is received; the bill then waits until an
-- admin on the phone (Staff app, Admin mode) or the owner or a manager on the PC approves it. Approving sends it to Bookr
-- (outbox kind 'purchase_bill'); un-approving (PC) sends the same bill as cancelled. bill_date is the date on the bill as
-- typed when it was received (else the date read from the photo, else the day it was received).
ALTER TABLE purchase_bills ADD COLUMN bill_date TEXT CHECK (bill_date IS NULL OR bill_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]');
ALTER TABLE purchase_bills ADD COLUMN approval TEXT CHECK (approval IS NULL OR approval IN ('approved', 'cancelled'));
ALTER TABLE purchase_bills ADD COLUMN approved_by_staff TEXT REFERENCES staff(id) ON DELETE SET NULL;
ALTER TABLE purchase_bills ADD COLUMN approved_by_server TEXT REFERENCES servers(id) ON DELETE SET NULL;
ALTER TABLE purchase_bills ADD COLUMN approved_at INTEGER;
ALTER TABLE purchase_bills ADD COLUMN cancelled_by_staff TEXT REFERENCES staff(id) ON DELETE SET NULL;
ALTER TABLE purchase_bills ADD COLUMN cancelled_at INTEGER;
CREATE INDEX purchase_bills_waiting_idx ON purchase_bills (business_id, status, approval);

-- The new message kind. SQLite cannot change a CHECK in place, so the outbox is rebuilt with the same rows (as in 0064).
CREATE TABLE outbox_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed', 'booking_advance', 'cash_entry', 'purchase_bill')),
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
