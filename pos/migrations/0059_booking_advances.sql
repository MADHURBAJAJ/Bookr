-- Booking team advances (owner, 30 Nov 2026): an advance the booking team (Varun) enters in Djubo, from today on, is sent to
-- Bookr as booking_advance; Varun proves it in the Staff app and Bookr confirms it. On confirmation the POS issues a
-- receipt in the RCPT series (not printed), held for the booking or on the room bill, and kept out of the counter's totals.
CREATE TABLE booking_advances (
  id            TEXT PRIMARY KEY,                       -- the advanceId Bookr knows; the same on every resend
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  booking_id    TEXT NOT NULL UNIQUE REFERENCES bookings(id),
  taken_by      TEXT NOT NULL,                          -- as Djubo writes it, e.g. "Varun Chopra"
  amount_paise  INTEGER NOT NULL CHECK (amount_paise >= 0),   -- as in Djubo now
  sent_paise    INTEGER,                                -- the amount last sent to Bookr
  cancelled     INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
  entered_at    INTEGER NOT NULL,
  settlement_id TEXT REFERENCES settlements(id),        -- the receipt, once Bookr confirms
  confirmed_at  INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE INDEX booking_advances_open ON booking_advances (business_id, settlement_id);

-- The receipt made from it: where it came from and who took it. A bank transfer is kept as a UPI payment into the account
-- it reached, marked here (a new payment mode would mean rebuilding the payments table).
ALTER TABLE settlements ADD COLUMN advance_id TEXT REFERENCES booking_advances(id);
ALTER TABLE settlements ADD COLUMN source TEXT CHECK (source IS NULL OR source IN ('djubo'));
ALTER TABLE settlements ADD COLUMN taken_by TEXT;
ALTER TABLE payments ADD COLUMN via TEXT CHECK (via IS NULL OR via IN ('bank'));

-- The new message kind. SQLite cannot change a CHECK in place, so the outbox is rebuilt with the same rows (as in 0057).
CREATE TABLE outbox_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed', 'booking_advance')),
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
