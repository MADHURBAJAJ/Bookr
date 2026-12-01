-- Payment proof notes and threads (owner approved 1 Dec 2026, data model change approved; POS side fc8084e).
-- A staff note on a screenshot (kept apart from read_note, which is Bookr's own reading note), a remark given with the
-- reason, and a thread of messages on each screenshot or booking advance between staff (Staff app) and Bookr (Owner,
-- Accountant). A message is words, a photo, or both.
ALTER TABLE proof_uploads ADD COLUMN staff_note TEXT;
ALTER TABLE proof_uploads ADD COLUMN staff_note_by TEXT;
ALTER TABLE proof_uploads ADD COLUMN staff_note_at INTEGER;
ALTER TABLE proof_uploads ADD COLUMN remark TEXT;

CREATE TABLE IF NOT EXISTS proof_messages (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('upload', 'advance')),
  target_id   TEXT NOT NULL,                  -- proof_uploads.id, or pos_booking_advances.advance_id
  from_side   TEXT NOT NULL CHECK (from_side IN ('staff', 'bookr')),
  by_name     TEXT NOT NULL,
  by_phone    TEXT,                           -- the Staff app user's mobile
  user_id     TEXT REFERENCES users(id),      -- a Bookr login
  at          INTEGER NOT NULL,
  text        TEXT,
  file_key    TEXT,
  media_type  TEXT,
  size_bytes  INTEGER,
  CHECK (text IS NOT NULL OR file_key IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS proof_messages_target_idx ON proof_messages (business_id, target_kind, target_id, at);

-- Who has seen a thread up to when: 'staff:<mobile>' (or 'staff:<name>' without one), or 'user:<id>' for a Bookr login.
CREATE TABLE IF NOT EXISTS proof_message_reads (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  reader      TEXT NOT NULL,
  read_at     INTEGER NOT NULL,
  PRIMARY KEY (business_id, target_kind, target_id, reader)
);
