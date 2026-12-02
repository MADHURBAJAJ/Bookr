-- POS Cash book (owner approved 2 Dec 2026; POS e08b170): every entry in the POS cash drawer book, as the POS sent it
-- (outbox kind cash_entry). Stored only; nothing is booked into the books. Only other_income is money taken (income);
-- deposits are money held for guests; taken_out is cash handed over (owner, safe, bank), not an expense. The Days cash tile shows them beside the Day close count.
CREATE TABLE IF NOT EXISTS pos_cash_entries (
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  entry_id      TEXT NOT NULL,                 -- the POS's id; a resend with the same id replaces the entry
  shift_day     TEXT NOT NULL CHECK (shift_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  at            INTEGER NOT NULL,
  dir           TEXT NOT NULL CHECK (dir IN ('in', 'out', 'none')),
  kind          TEXT NOT NULL CHECK (kind IN ('money_added', 'other_income', 'staff_back', 'deposit', 'expense', 'staff_advance', 'deposit_back', 'deposit_used', 'taken_out')),
  head          TEXT,                          -- an expense's head, as named in the POS
  person        TEXT,
  amount_paise  INTEGER NOT NULL CHECK (amount_paise > 0),
  note          TEXT,
  ref_id        TEXT,                          -- deposit_back / deposit_used: the deposit entry it settles
  by_name       TEXT NOT NULL,
  approved_by   TEXT,
  message_id    TEXT NOT NULL,                 -- the last message it came in
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (business_id, entry_id)
);
CREATE INDEX IF NOT EXISTS pos_cash_entries_day_idx ON pos_cash_entries (business_id, shift_day);

-- cash_entry messages as they came, so a message sent twice is stored once (pos_messages' kind check is not widened).
CREATE TABLE IF NOT EXISTS pos_cash_messages (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  entry_id    TEXT,
  body        TEXT NOT NULL CHECK (json_valid(body)),
  outcome     TEXT NOT NULL CHECK (outcome IN ('stored', 'rejected')),
  note        TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pos_cash_messages_business_idx ON pos_cash_messages (business_id, received_at);
