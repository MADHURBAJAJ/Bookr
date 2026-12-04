-- Room invoices to Bookr (owner, 4 Dec 2026: "Outbox change approved"). Bookr books room sales at invoice time, so the POS
-- sends each room invoice (room_invoice), each room credit note (room_credit_note), and each stay checked out with no
-- invoice (room_no_invoice, for Bookr to list and check), each with the room account line by line. They wait in the outbox
-- until Bookr stores them (BOOKR_ROOMS = '1'). SQLite cannot change a CHECK in place, so the outbox is rebuilt with the
-- same rows (as in 0071).
CREATE TABLE outbox_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed', 'booking_advance', 'cash_entry', 'purchase_bill', 'payment_method_changed', 'room_invoice', 'room_credit_note', 'room_no_invoice')),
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
