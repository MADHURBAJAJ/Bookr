-- Cash to book (owner, 4 Dec 2026, approved mock and data model): cash paid out of the POS drawer (cash book entries:
-- expenses and money taken out) booked into the new books the way bank lines are. A person books each line; Bookr suggests.
--
-- vouchers gains the source 'pos_cash' (owner chose a mark of its own over 'manual'). SQLite cannot change a CHECK in
-- place, so vouchers is copied as in 0061: the two tables that point to it are copied first to tables that point to the
-- new one, then the old ones dropped before vouchers, so dropping vouchers deletes nothing that is kept.
PRAGMA defer_foreign_keys = true;

CREATE TABLE vouchers_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  day         TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  type        TEXT NOT NULL CHECK (type IN ('opening', 'sales', 'purchase', 'receipt', 'payment', 'contra', 'journal')),
  ref         TEXT,
  narration   TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('opening', 'pos_bill', 'pos_receipt', 'pos_purchase', 'pos_cash', 'day_check', 'bank', 'manual')),
  source_id   TEXT,
  created_by  TEXT REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
INSERT INTO vouchers_new (id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at)
  SELECT id, business_id, day, type, ref, narration, source_kind, source_id, created_by, created_at, updated_at FROM vouchers;

CREATE TABLE voucher_lines_new (
  id          TEXT PRIMARY KEY,
  voucher_id  TEXT NOT NULL REFERENCES vouchers_new(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  ledger_id   TEXT NOT NULL REFERENCES ledgers(id),
  dr_paise    INTEGER NOT NULL DEFAULT 0 CHECK (typeof(dr_paise) = 'integer' AND dr_paise >= 0),
  cr_paise    INTEGER NOT NULL DEFAULT 0 CHECK (typeof(cr_paise) = 'integer' AND cr_paise >= 0),
  party       TEXT,
  note        TEXT,
  CHECK (dr_paise = 0 OR cr_paise = 0)
);
INSERT INTO voucher_lines_new (id, voucher_id, business_id, ledger_id, dr_paise, cr_paise, party, note)
  SELECT id, voucher_id, business_id, ledger_id, dr_paise, cr_paise, party, note FROM voucher_lines;

CREATE TABLE bank_row_books_new (
  bank_row_id TEXT PRIMARY KEY REFERENCES bank_rows(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  voucher_id  TEXT REFERENCES vouchers_new(id) ON DELETE CASCADE,
  note        TEXT,
  done_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  done_at     INTEGER NOT NULL,
  CHECK (voucher_id IS NOT NULL OR length(trim(coalesce(note, ''))) > 0)
);
INSERT INTO bank_row_books_new (bank_row_id, business_id, voucher_id, note, done_by, done_at)
  SELECT bank_row_id, business_id, voucher_id, note, done_by, done_at FROM bank_row_books;

DROP TABLE bank_row_books;
DROP TABLE voucher_lines;
DROP TABLE vouchers;
ALTER TABLE vouchers_new RENAME TO vouchers;
ALTER TABLE voucher_lines_new RENAME TO voucher_lines;
ALTER TABLE bank_row_books_new RENAME TO bank_row_books;
CREATE UNIQUE INDEX vouchers_source_key ON vouchers (business_id, source_kind, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX vouchers_day_idx ON vouchers (business_id, day);
CREATE INDEX voucher_lines_voucher_idx ON voucher_lines (voucher_id);
CREATE INDEX voucher_lines_ledger_idx ON voucher_lines (business_id, ledger_id);
CREATE INDEX bank_row_books_voucher_idx ON bank_row_books (voucher_id);

-- Each POS cash entry booked (voucher_id) or skipped with a note; undoing the voucher puts it back.
CREATE TABLE cash_entry_books (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  entry_id    TEXT NOT NULL,
  voucher_id  TEXT REFERENCES vouchers(id) ON DELETE CASCADE,   -- NULL: skipped
  paise       INTEGER NOT NULL CHECK (paise > 0),               -- the entry's amount when booked
  note        TEXT,
  done_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  done_at     INTEGER NOT NULL,
  PRIMARY KEY (business_id, entry_id),
  CHECK (voucher_id IS NOT NULL OR length(trim(coalesce(note, ''))) > 0)
);
CREATE INDEX cash_entry_books_voucher_idx ON cash_entry_books (voucher_id);

-- "Next time, POS head <head> with <word> in the note is this ledger": checked first when suggesting.
CREATE TABLE cash_rules (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  head        TEXT NOT NULL,                                     -- lower case, '' for none
  word        TEXT NOT NULL CHECK (length(word) > 0),            -- lower case
  ledger_id   TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (business_id, head, word)
);
