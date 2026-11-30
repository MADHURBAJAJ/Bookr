-- Payment proof app (approved 30 Nov 2026, mock "Payment proof: every case"). Staff tick the UPI bills and receipts a
-- payment covers, from a list of what the POS sent, and add one screenshot. Bookr reads the amount and compares it with
-- what was ticked: within ₹50 is a round-off, more asks staff why. The only link between a screenshot and the money is
-- what staff ticked; nothing is inferred. The POS and the WhatsApp proof are not changed.

-- One screenshot or photo, as added.
CREATE TABLE IF NOT EXISTS proof_uploads (
  id              TEXT PRIMARY KEY,
  business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  created_by      TEXT NOT NULL REFERENCES users(id),
  created_at      INTEGER NOT NULL,
  how             TEXT NOT NULL CHECK (how IN ('camera', 'upload')),
  file_key        TEXT NOT NULL,
  media_type      TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  shift_day       TEXT NOT NULL,                 -- the shift it was added in
  ticked_paise    INTEGER NOT NULL,              -- what staff ticked, all together
  -- Reading, in the background (the minute job, and a nudge right after it is added).
  read_status     TEXT NOT NULL DEFAULT 'waiting' CHECK (read_status IN ('waiting', 'reading', 'read', 'failed')),
  read_tries      INTEGER NOT NULL DEFAULT 0,
  read_started_at INTEGER,
  read_at         INTEGER,
  read_json       TEXT,                          -- what Claude read, kept for the accountant
  amount_paise    INTEGER,                       -- the amount read
  utr             TEXT,
  doc_at          INTEGER,                       -- the time on the screenshot
  read_note       TEXT,
  -- matched (same), roundoff (within ₹50), needs (staff to say why, or a read problem), explained (staff said why;
  -- the accountant closes it), closed (accountant), removed (wrong screenshot: its ticks go back to the list).
  status          TEXT NOT NULL DEFAULT 'reading' CHECK (status IN ('reading', 'matched', 'roundoff', 'needs', 'explained', 'closed', 'removed')),
  diff_paise      INTEGER,                       -- read minus ticked
  reason          TEXT,
  reason_by       TEXT REFERENCES users(id),
  reason_at       INTEGER,
  closed_by       TEXT REFERENCES users(id),
  closed_at       INTEGER,
  close_note      TEXT
);
CREATE INDEX IF NOT EXISTS proof_uploads_biz_idx ON proof_uploads (business_id, status, created_at);
CREATE INDEX IF NOT EXISTS proof_uploads_read_idx ON proof_uploads (read_status);

-- What a screenshot was ticked against: a POS bill (its UPI part) or a receipt (by its POS payment id).
CREATE TABLE IF NOT EXISTS proof_links (
  upload_id       TEXT NOT NULL REFERENCES proof_uploads(id) ON DELETE CASCADE,
  business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  target_kind     TEXT NOT NULL CHECK (target_kind IN ('bill', 'receipt')),
  target_key      TEXT NOT NULL,                 -- pos_bills.id, or the receipt's payment_id
  amount_paise    INTEGER NOT NULL,
  PRIMARY KEY (upload_id, target_kind, target_key)
);
CREATE INDEX IF NOT EXISTS proof_links_target_idx ON proof_links (business_id, target_kind, target_key);

-- From the POS (30 Nov 2026): the guest's phone number on credit and receipt payments, and the advance receipts the POS
-- issues by itself for a Djubo advance (source 'djubo', taken_by the booking person, e.g. Varun).
ALTER TABLE pos_payment_lines ADD COLUMN debtor_phone TEXT;
ALTER TABLE pos_payment_lines ADD COLUMN source TEXT;
ALTER TABLE pos_payment_lines ADD COLUMN taken_by TEXT;

-- A Bookr login's name in the POS (e.g. "Varun"): receipts the POS marks as taken by that name are that person's list.
ALTER TABLE memberships ADD COLUMN pos_name TEXT;
