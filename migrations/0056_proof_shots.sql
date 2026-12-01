-- One payment proved by several screenshots (owner approved 2 Dec 2026; POS side fa5cb26). A guest sometimes pays one
-- bill or receipt with two UPI payments, or two card slips. The first screenshot stays on proof_uploads; screenshots 2 to
-- 6 are here. Once all are read, the upload's amount_paise is their sum, matched against what was ticked as before.
-- first_paise / first_note keep the first screenshot's own amount and note, since amount_paise becomes the sum.
ALTER TABLE proof_uploads ADD COLUMN first_paise INTEGER;
ALTER TABLE proof_uploads ADD COLUMN first_note TEXT;

CREATE TABLE IF NOT EXISTS proof_shots (
  id              TEXT PRIMARY KEY,
  upload_id       TEXT NOT NULL REFERENCES proof_uploads(id) ON DELETE CASCADE,
  business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  n               INTEGER NOT NULL CHECK (n BETWEEN 2 AND 6),   -- its place in the upload (the first is the upload itself)
  created_by      TEXT REFERENCES users(id),
  staff_name      TEXT,
  staff_phone     TEXT,
  created_at      INTEGER NOT NULL,
  how             TEXT NOT NULL CHECK (how IN ('camera', 'upload')),
  file_key        TEXT NOT NULL,
  media_type      TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  read_status     TEXT NOT NULL DEFAULT 'waiting' CHECK (read_status IN ('waiting', 'reading', 'read', 'failed')),
  read_tries      INTEGER NOT NULL DEFAULT 0,
  read_started_at INTEGER,
  read_at         INTEGER,
  read_json       TEXT,
  amount_paise    INTEGER,
  transfer        TEXT CHECK (transfer IN ('upi', 'bank')),
  payee           TEXT,
  utr             TEXT,
  doc_at          INTEGER,
  card_approval   TEXT,
  card_last4      TEXT,
  read_note       TEXT,
  UNIQUE (upload_id, n)
);
CREATE INDEX IF NOT EXISTS proof_shots_read_idx ON proof_shots (read_status);
CREATE INDEX IF NOT EXISTS proof_shots_utr_idx ON proof_shots (business_id, utr);
