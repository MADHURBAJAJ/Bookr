-- Don't ask / Ignore (approved 30 Nov 2026, mock dont-ask v3). The Owner or Accountant marks a WhatsApp photo, or a
-- window of time, so Bookr's payment checks leave it alone:
--   no_ask  no question or reminder in the group about it; the ✅ still goes on it when it matches, and it is still checked.
--   ignore  nothing posted about it, no ✅, and it is not used to match any bill. It stays in the inbox, marked Ignored.
-- The reason is optional for both. A photo's own mark wins over a window it falls in.
ALTER TABLE wa_items ADD COLUMN ask_mark TEXT CHECK (ask_mark IN ('no_ask', 'ignore'));
ALTER TABLE wa_items ADD COLUMN ask_mark_by TEXT REFERENCES users(id);
ALTER TABLE wa_items ADD COLUMN ask_mark_at INTEGER;
ALTER TABLE wa_items ADD COLUMN ask_mark_reason TEXT;

-- A window of time paused: every photo posted in it (by its sent time, so also one posted late into it) takes the mark.
CREATE TABLE wa_pauses (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  from_at INTEGER NOT NULL,
  to_at INTEGER NOT NULL,
  mark TEXT NOT NULL CHECK (mark IN ('no_ask', 'ignore')),
  reason TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  removed_by TEXT REFERENCES users(id),
  removed_at INTEGER,
  CHECK (to_at > from_at)
);
CREATE INDEX wa_pauses_business ON wa_pauses (business_id, from_at);
