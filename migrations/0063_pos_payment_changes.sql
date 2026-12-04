-- A POS payment's method changed (owner approved 4 Dec 2026): cash pressed instead of UPI, and the like. While the POS
-- day is open the POS changes it and sends payment_method_changed; after it closes the owner or accountant changes it in
-- Bookr. Each row is one change (or one refused or repeated message), so the payment shows its history.
CREATE TABLE pos_payment_changes (
  id            TEXT PRIMARY KEY,                -- the POS message id, or Bookr's own for a change made in Bookr
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  payment_id    TEXT,                            -- pos_payment_lines.payment_id (null when a message named none)
  source        TEXT NOT NULL CHECK (source IN ('pos', 'bookr')),
  outcome       TEXT NOT NULL CHECK (outcome IN ('changed', 'same', 'rejected')),
  from_mode     TEXT,
  to_mode       TEXT,
  from_account  TEXT,                            -- the pay account's name before (UPI QR, card machine), if any
  to_account    TEXT,
  amount_paise  INTEGER,
  reason        TEXT,
  changed_by    TEXT,                            -- the POS user's name, or the Bookr user's name
  user_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  at            INTEGER,                         -- when it was changed (the POS's time for a POS change)
  body          TEXT,                            -- the POS message as sent
  note          TEXT,                            -- why it was refused
  received_at   INTEGER NOT NULL
);
CREATE INDEX pos_payment_changes_pay_idx ON pos_payment_changes (business_id, payment_id, received_at);
