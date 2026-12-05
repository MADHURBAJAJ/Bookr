-- Desk advances to Bookr (owner, 5 Dec 2026; Bookr agreed the shape): a desk_advance message per desk advance or deposit with
-- its booking, dates and status, held until Bookr stores them (BOOKR_DESKADV = '1'). The outbox is rebuilt with the same rows.
CREATE TABLE outbox_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed', 'booking_advance', 'cash_entry', 'purchase_bill', 'payment_method_changed', 'room_invoice', 'room_credit_note', 'room_no_invoice', 'ota_payout', 'room_opening', 'card_report', 'desk_advance')),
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
