-- Payment proof (approved 30 Nov 2026; screens in the XOXO Staff app, design "Payment proof · Staff app"). Bookr does the
-- work, the Staff app shows it: the POS server calls Bookr with its key and says which staff member is using it.
-- - Reception and desk staff tick the UPI bills and UPI receipts one payment covers and add one screenshot. Bookr reads
--   it and compares: the same or within ₹50 is done, more asks staff why. Nothing is inferred: a screenshot is linked
--   only to what staff ticked.
-- - The booking team (Varun) adds the screenshot or bank slip for a Djubo booking advance the POS sent. Only an exact
--   match is confirmed; any difference waits until the amount is corrected in Djubo. The POS then issues the receipt.

-- One screenshot or photo, as added.
CREATE TABLE IF NOT EXISTS proof_uploads (
  id              TEXT PRIMARY KEY,
  business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  created_by      TEXT REFERENCES users(id),      -- a Bookr login (Owner or Accountant), or NULL from the Staff app
  staff_name      TEXT,                           -- the Staff app user (POS name), when added there
  staff_phone     TEXT,
  created_at      INTEGER NOT NULL,
  how             TEXT NOT NULL CHECK (how IN ('camera', 'upload')),
  file_key        TEXT NOT NULL,
  media_type      TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  shift_day       TEXT NOT NULL,                 -- the shift it was added in
  ticked_paise    INTEGER NOT NULL,              -- what was ticked, all together (an advance: its amount when added)
  -- Reading, in the background (the minute job, and a nudge right after it is added).
  read_status     TEXT NOT NULL DEFAULT 'waiting' CHECK (read_status IN ('waiting', 'reading', 'read', 'failed')),
  read_tries      INTEGER NOT NULL DEFAULT 0,
  read_started_at INTEGER,
  read_at         INTEGER,
  read_json       TEXT,                          -- what Claude read, kept for the accountant
  amount_paise    INTEGER,                       -- the amount read
  transfer        TEXT CHECK (transfer IN ('upi', 'bank')),   -- read: a UPI payment or a bank transfer (NEFT / IMPS / RTGS)
  payee           TEXT,                          -- read: the receiving UPI id or bank account
  utr             TEXT,
  doc_at          INTEGER,                       -- the time on the screenshot
  read_note       TEXT,
  -- matched (same; an advance: confirmed), roundoff (within ₹50), needs (staff to say why, or a read problem),
  -- pending (an advance whose Djubo amount differs: waits for the corrected amount), explained (staff said why; the
  -- accountant closes it), closed (accountant), removed (wrong screenshot: its ticks go back to the list).
  status          TEXT NOT NULL DEFAULT 'reading' CHECK (status IN ('reading', 'matched', 'roundoff', 'needs', 'pending', 'explained', 'closed', 'removed')),
  diff_paise      INTEGER,                       -- read minus ticked
  reason          TEXT,
  reason_by       TEXT,                          -- who gave the reason (a name)
  reason_at       INTEGER,
  closed_by       TEXT REFERENCES users(id),
  closed_at       INTEGER,
  close_note      TEXT,
  CHECK (created_by IS NOT NULL OR staff_name IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS proof_uploads_biz_idx ON proof_uploads (business_id, status, created_at);
CREATE INDEX IF NOT EXISTS proof_uploads_read_idx ON proof_uploads (read_status);

-- What a screenshot was ticked against: a POS bill (its UPI part), a receipt (by its POS payment id), or a booking advance.
CREATE TABLE IF NOT EXISTS proof_links (
  upload_id       TEXT NOT NULL REFERENCES proof_uploads(id) ON DELETE CASCADE,
  business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  target_kind     TEXT NOT NULL CHECK (target_kind IN ('bill', 'receipt', 'advance')),
  target_key      TEXT NOT NULL,                 -- pos_bills.id, the receipt's payment_id, or the advance_id
  amount_paise    INTEGER NOT NULL,
  PRIMARY KEY (upload_id, target_kind, target_key)
);
CREATE INDEX IF NOT EXISTS proof_links_target_idx ON proof_links (business_id, target_kind, target_key);

-- A Djubo booking advance the booking team entered, as the POS last sent it (message kind booking_advance, from
-- 1 Dec 2026). amount_paise is the booking team's own change to Djubo's paid amount. The POS resends with the same
-- advance_id when it changes or is cancelled; it issues the receipt only after Bookr confirms the screenshot.
CREATE TABLE IF NOT EXISTS pos_booking_advances (
  business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  advance_id      TEXT NOT NULL,
  booking_no      TEXT NOT NULL,
  guest_name      TEXT NOT NULL,
  guest_phone     TEXT,
  room            TEXT,
  stay_from       TEXT,
  stay_to         TEXT,
  amount_paise    INTEGER NOT NULL,
  taken_by        TEXT NOT NULL,
  taken_by_phone  TEXT,
  entered_at      INTEGER NOT NULL,
  cancelled       INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
  message_id      TEXT NOT NULL,                 -- the last message it came in
  updated_at      INTEGER NOT NULL,
  receipt_payment_id TEXT,                       -- the POS receipt issued for it, once it comes
  receipt_no      TEXT,
  receipt_at      INTEGER,
  PRIMARY KEY (business_id, advance_id)
);

-- booking_advance messages as they came, so a message sent twice is stored once (pos_messages' kind check is not
-- widened: six tables point to it, see 0051).
CREATE TABLE IF NOT EXISTS pos_advance_messages (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  advance_id  TEXT,
  body        TEXT NOT NULL CHECK (json_valid(body)),
  outcome     TEXT NOT NULL CHECK (outcome IN ('stored', 'rejected')),
  note        TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pos_advance_messages_business_idx ON pos_advance_messages (business_id, received_at);

-- POS payment lines, rebuilt to allow mode 'bank' (a bank transfer on a receipt) and to carry, from 30 Nov 2026: the
-- guest's phone, where a receipt came from (source 'djubo'), who took it, its booking advance and its UTR. Nothing
-- points to this table, so it can be dropped and renamed; every row is copied as it was.
CREATE TABLE pos_payment_lines_new (
  id             TEXT PRIMARY KEY,
  business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  message_id     TEXT NOT NULL REFERENCES pos_messages(id),
  bill_id        TEXT REFERENCES pos_bills(id),
  payment_id     TEXT NOT NULL,                  -- the POS payment (one tender can be shared over bills paid together)
  kind           TEXT NOT NULL CHECK (kind IN ('bill', 'receipt', 'advance')),
  mode           TEXT NOT NULL CHECK (mode IN ('cash', 'upi', 'card', 'bank', 'room', 'credit', 'comp', 'advance')),
  amount_paise   INTEGER NOT NULL CHECK (amount_paise > 0),
  payment_total_paise INTEGER NOT NULL,          -- the whole tender (what the bank or card machine shows)
  account_id     TEXT REFERENCES accounts(id) ON DELETE SET NULL,   -- UPI or bank: the Bookr account it pays into
  pay_account    TEXT,                           -- UPI: the QR's name in the POS
  card_approval  TEXT,
  card_last4     TEXT,
  debtor_name    TEXT,                           -- room folio or credit account
  comp_guest     TEXT,
  comp_reason    TEXT,
  paid_at        INTEGER NOT NULL,
  shift_day      TEXT NOT NULL,
  debtor_phone   TEXT,
  source         TEXT,
  taken_by       TEXT,
  advance_id     TEXT,
  utr            TEXT
);
INSERT INTO pos_payment_lines_new (id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, account_id,
    pay_account, card_approval, card_last4, debtor_name, comp_guest, comp_reason, paid_at, shift_day)
  SELECT id, business_id, message_id, bill_id, payment_id, kind, mode, amount_paise, payment_total_paise, account_id,
    pay_account, card_approval, card_last4, debtor_name, comp_guest, comp_reason, paid_at, shift_day FROM pos_payment_lines;
DROP TABLE pos_payment_lines;
ALTER TABLE pos_payment_lines_new RENAME TO pos_payment_lines;
CREATE INDEX IF NOT EXISTS pos_payment_lines_shift_idx ON pos_payment_lines (business_id, shift_day);
CREATE INDEX IF NOT EXISTS pos_payment_lines_bill_idx ON pos_payment_lines (bill_id);
CREATE INDEX IF NOT EXISTS pos_payment_lines_advance_idx ON pos_payment_lines (business_id, advance_id);
