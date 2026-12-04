-- Book bank · Reconcile UPI (owner, 4 Dec 2026, mock approved; table approved): a bank line booked by hand to a booking's
-- advance (Advance from guests · booking no). When the booking's screenshot comes on a later day, Bookr knows the booking
-- already has money: the same UTR is matched late (the advance counts once); another UTR is asked about.
CREATE TABLE IF NOT EXISTS bank_advance_links (
  bank_row_id TEXT PRIMARY KEY REFERENCES bank_rows(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  advance_id  TEXT NOT NULL,                      -- pos_booking_advances.advance_id
  booking_no  TEXT NOT NULL,
  voucher_id  TEXT NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bank_advance_links_advance_idx ON bank_advance_links (business_id, advance_id);
