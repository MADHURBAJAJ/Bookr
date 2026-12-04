-- Room sales (owner, 4 Dec 2026, mock approved; tables approved "yes tables", and pos_room_messages and pos_ota_payouts
-- approved the same day). The POS sends each room tax invoice, room credit note, check-out with no invoice and OTA payout.
-- Bookr keeps each as it came and books invoices and credit notes from 1 Dec 2026 (LEDGER_START); OTA payouts are booked
-- from Book bank · Money in. Invoices and credit notes never change in the POS; a message sent again (v: 2) replaces the row.

-- Every message of the five kinds, stored or refused, with why. room_opening (approved 4 Dec, "yes build it") is kept here only:
-- the last stored one is the POS's opening per booking as at 30 Nov, offered on the Opening screen.
CREATE TABLE pos_room_messages (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('room_invoice', 'room_credit_note', 'room_no_invoice', 'ota_payout', 'room_opening')),
  ref         TEXT,
  body        TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('stored', 'rejected')),
  note        TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX pos_room_messages_business_idx ON pos_room_messages (business_id, received_at);

-- A room tax invoice: one per stay, made at check-out. body = the message as sent (bookings, lines, account lines).
CREATE TABLE pos_room_invoices (
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  invoice_id    TEXT NOT NULL,
  invoice_no    TEXT NOT NULL,
  shift_day     TEXT NOT NULL,
  stay_id       TEXT NOT NULL,
  room          TEXT NOT NULL,
  guest_name    TEXT,
  check_in      TEXT,
  check_out     TEXT,
  nights        INTEGER,
  gst_rate_bp   INTEGER NOT NULL,
  taxable_paise INTEGER NOT NULL,
  cgst_paise    INTEGER NOT NULL,
  sgst_paise    INTEGER NOT NULL,
  total_paise   INTEGER NOT NULL,
  body          TEXT NOT NULL CHECK (json_valid(body)),
  message_id    TEXT NOT NULL REFERENCES pos_room_messages(id),
  seen_by       TEXT REFERENCES users(id) ON DELETE SET NULL,   -- a hand change to rent looked at
  seen_at       INTEGER,
  received_at   INTEGER NOT NULL,
  PRIMARY KEY (business_id, invoice_id)
);
CREATE UNIQUE INDEX pos_room_invoices_no_idx ON pos_room_invoices (business_id, invoice_no);
CREATE INDEX pos_room_invoices_day_idx ON pos_room_invoices (business_id, shift_day);

-- A room credit note: rent given back on an invoice. credit_to: guest_refund (refund_mode cash | upi) or nobody.
CREATE TABLE pos_room_credit_notes (
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  cn_id         TEXT NOT NULL,
  cn_no         TEXT NOT NULL,
  invoice_id    TEXT,
  invoice_no    TEXT,
  shift_day     TEXT NOT NULL,
  reason        TEXT,
  taxable_paise INTEGER NOT NULL,
  cgst_paise    INTEGER NOT NULL,
  sgst_paise    INTEGER NOT NULL,
  total_paise   INTEGER NOT NULL,
  refund_mode   TEXT,
  credit_to     TEXT,
  body          TEXT NOT NULL CHECK (json_valid(body)),
  message_id    TEXT NOT NULL REFERENCES pos_room_messages(id),
  seen_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
  seen_at       INTEGER,
  received_at   INTEGER NOT NULL,
  PRIMARY KEY (business_id, cn_id)
);
CREATE INDEX pos_room_credit_notes_day_idx ON pos_room_credit_notes (business_id, shift_day);

-- A stay checked out with no invoice (rent unknown or none). Not booked; listed to check.
CREATE TABLE pos_room_no_invoice (
  business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  stay_id        TEXT NOT NULL,
  shift_day      TEXT NOT NULL,
  room           TEXT,
  why            TEXT,
  body           TEXT NOT NULL CHECK (json_valid(body)),
  message_id     TEXT NOT NULL REFERENCES pos_room_messages(id),
  seen_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  seen_at        INTEGER,
  received_at    INTEGER NOT NULL,
  PRIMARY KEY (business_id, stay_id)
);
CREATE INDEX pos_room_no_invoice_day_idx ON pos_room_no_invoice (business_id, shift_day);

-- An OTA payout with its per-booking breakdown (gross, commission, GST on it, TCS, TDS, net) in body.lines.
CREATE TABLE pos_ota_payouts (
  business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  ref          TEXT NOT NULL,
  ota          TEXT NOT NULL,
  payout_day   TEXT NOT NULL,
  utr          TEXT,
  amount_paise INTEGER NOT NULL,
  body         TEXT NOT NULL CHECK (json_valid(body)),
  message_id   TEXT NOT NULL REFERENCES pos_room_messages(id),
  voucher_id   TEXT REFERENCES vouchers(id) ON DELETE SET NULL,   -- booked from Money in
  received_at  INTEGER NOT NULL,
  PRIMARY KEY (business_id, ref)
);
CREATE INDEX pos_ota_payouts_utr_idx ON pos_ota_payouts (business_id, utr);
