-- Change a payment's method after it has gone to Bookr (owner, 4 Dec 2026): the POS sends payment_method_changed and
-- Bookr changes that payment and posts its books again. SQLite cannot change a CHECK in place, so the outbox is rebuilt
-- with the same rows (as in 0070).
CREATE TABLE outbox_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed', 'booking_advance', 'cash_entry', 'purchase_bill', 'payment_method_changed')),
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
