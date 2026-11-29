-- WhatsApp payment checks (approved 29 Nov 2026). Bookr checks each POS bill against the proof staff post in the Guest
-- payment group and, in that group, puts ✅ on proof that matches or asks about what does not (the 36 cases on the owner's
-- checklist). The listener on the reception number posts what Bookr queues, in groups switched on here only, at most 60
-- sends an hour a group. Staff text replies come back and are stored for reconciliation: nothing is entered in the POS.
-- Also stores the POS's new messages (29 Nov 2026): bills still open at a shift close, bills changed after printing, and
-- the shift close's reconciliation fields.
PRAGMA defer_foreign_keys = true;

-- Post checks in this group (the owner switches it on; off by default).
ALTER TABLE wa_groups ADD COLUMN post_checks INTEGER NOT NULL DEFAULT 0 CHECK (post_checks IN (0, 1));

-- A text message in a group Bookr reads: mostly a staff reply to one of Bookr's questions.
CREATE TABLE wa_texts (
  id            TEXT PRIMARY KEY,
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  group_id      TEXT NOT NULL REFERENCES wa_groups(id) ON DELETE CASCADE,
  wa_message_id TEXT NOT NULL UNIQUE,
  sender_number TEXT,
  sender_name   TEXT,
  sent_at       INTEGER NOT NULL,
  text          TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  reply_to_id   TEXT,
  used          INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
  created_at    INTEGER NOT NULL
);
CREATE INDEX wa_texts_reply_idx ON wa_texts (reply_to_id);
CREATE INDEX wa_texts_group_idx ON wa_texts (group_id, sent_at);

-- One thing found: a bill, a photo or a payment, and the case on the checklist (scenario 1-36). topic keeps one row per
-- thing and case. note is the accountant's line. state: open (waiting for staff or the accountant), answered (staff
-- replied; their answer is stored), closed (the proof came, or the accountant marked it).
CREATE TABLE wa_checks (
  id            TEXT PRIMARY KEY,
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  group_id      TEXT REFERENCES wa_groups(id) ON DELETE SET NULL,
  shift_day     TEXT NOT NULL CHECK (shift_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  scenario      INTEGER NOT NULL CHECK (scenario BETWEEN 1 AND 36),
  topic         TEXT NOT NULL,
  bill_no       TEXT,
  item_id       TEXT REFERENCES wa_items(id) ON DELETE SET NULL,
  diff_paise    INTEGER,
  note          TEXT NOT NULL,
  flag          INTEGER NOT NULL DEFAULT 0 CHECK (flag IN (0, 1)),   -- also for the owner (over 20% of the bill, or the shift over ₹100)
  state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'closed')),
  asked_at      INTEGER,
  reminded_at   INTEGER,
  answer_text   TEXT,
  answer_json   TEXT CHECK (answer_json IS NULL OR json_valid(answer_json)),
  answer_by     TEXT,
  answered_at   INTEGER,
  closed_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  closed_at     INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (business_id, topic)
);
CREATE INDEX wa_checks_day_idx ON wa_checks (business_id, shift_day, state);

-- What the listener is to post, and what it posted. A message can quote a WhatsApp message and tag its sender; a
-- reaction is ✅ on one message, once.
CREATE TABLE wa_outbox (
  id              TEXT PRIMARY KEY,
  business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  group_id        TEXT NOT NULL REFERENCES wa_groups(id) ON DELETE CASCADE,
  check_id        TEXT REFERENCES wa_checks(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('message', 'react')),
  text            TEXT,
  quote_id        TEXT,
  mention_id      TEXT,
  react_to_id     TEXT,
  emoji           TEXT,
  status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'dropped')),
  error           TEXT,
  sent_message_id TEXT,
  served_at       INTEGER,
  sent_at         INTEGER,
  created_at      INTEGER NOT NULL,
  CHECK ((kind = 'message' AND text IS NOT NULL) OR (kind = 'react' AND react_to_id IS NOT NULL AND emoji IS NOT NULL))
);
CREATE UNIQUE INDEX wa_outbox_react_key ON wa_outbox (react_to_id) WHERE kind = 'react';
CREATE INDEX wa_outbox_queue_idx ON wa_outbox (status, created_at);
CREATE INDEX wa_outbox_sent_idx ON wa_outbox (sent_message_id);
CREATE INDEX wa_outbox_group_idx ON wa_outbox (group_id, sent_at);

-- The POS's messages: two new kinds. pos_messages is rebuilt to widen its kind check; the tables that point to it keep
-- their rows (nothing cascades from it, and the foreign keys are checked at the end).
CREATE TABLE pos_messages_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed')),
  body        TEXT NOT NULL CHECK (json_valid(body)),
  outcome     TEXT NOT NULL CHECK (outcome IN ('stored', 'rejected')),
  note        TEXT,
  received_at INTEGER NOT NULL
);
INSERT INTO pos_messages_new SELECT id, business_id, kind, body, outcome, note, received_at FROM pos_messages;
DROP TABLE pos_messages;
ALTER TABLE pos_messages_new RENAME TO pos_messages;
CREATE INDEX IF NOT EXISTS pos_messages_business_idx ON pos_messages (business_id, received_at);

-- A bill still printed but not paid when a shift closed (open), or a bill changed after it was printed (changed: rebill,
-- a reprint, or another change the POS names).
CREATE TABLE pos_bill_events (
  id             TEXT PRIMARY KEY,
  business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  message_id     TEXT NOT NULL REFERENCES pos_messages(id),
  kind           TEXT NOT NULL CHECK (kind IN ('open', 'changed')),
  change         TEXT,
  bill_id        TEXT,
  bill_no        TEXT,
  before_bill_no TEXT,
  before_paise   INTEGER,
  after_paise    INTEGER,
  reason         TEXT,
  by_name        TEXT,
  place          TEXT,
  at             INTEGER NOT NULL,
  shift_day      TEXT NOT NULL,
  body           TEXT NOT NULL CHECK (json_valid(body))
);
CREATE INDEX pos_bill_events_day_idx ON pos_bill_events (business_id, shift_day, kind);

-- A shift close's reconciliation fields (bills printed, settled, voided, totals per mode, open bills, counted or not),
-- as the POS sent them. A close with no drawer count has no counted amount.
CREATE TABLE pos_shift_closes_new (
  business_id      TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  shift_day        TEXT NOT NULL,
  message_id       TEXT NOT NULL REFERENCES pos_messages(id),
  counted_paise    INTEGER,
  expected_paise   INTEGER,
  difference_paise INTEGER,
  difference_reason TEXT,
  closed_at        INTEGER NOT NULL,
  closed_by        TEXT,
  drawer_counted   INTEGER NOT NULL DEFAULT 1 CHECK (drawer_counted IN (0, 1)),
  auto             INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0, 1)),
  recon_json       TEXT CHECK (recon_json IS NULL OR json_valid(recon_json)),
  PRIMARY KEY (business_id, shift_day)
);
INSERT INTO pos_shift_closes_new (business_id, shift_day, message_id, counted_paise, expected_paise, difference_paise, difference_reason, closed_at, closed_by)
  SELECT business_id, shift_day, message_id, counted_paise, expected_paise, difference_paise, difference_reason, closed_at, closed_by FROM pos_shift_closes;
DROP TABLE pos_shift_closes;
ALTER TABLE pos_shift_closes_new RENAME TO pos_shift_closes;
