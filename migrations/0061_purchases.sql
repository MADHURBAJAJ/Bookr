-- Purchases (owner, 3 Dec 2026): a supplier bill received in the POS and approved there by the admin comes to Bookr and is
-- booked as a Purchase voucher: Dr bar purchases, Cr the supplier (a ledger under Sundry creditors). Payments to the
-- supplier, from the bank, cash or a director, go to the supplier's ledger, so the cost is booked once whoever pays.
--
-- vouchers gains the type 'purchase' and the source 'pos_purchase'. SQLite cannot change a CHECK in place, so vouchers is
-- copied to a new table. The two tables that point to it (voucher_lines, bank_row_books) are copied first to tables that
-- point to the new one and the old ones dropped before vouchers, so dropping vouchers deletes nothing that is kept.
PRAGMA defer_foreign_keys = true;

CREATE TABLE vouchers_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  day         TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  type        TEXT NOT NULL CHECK (type IN ('opening', 'sales', 'purchase', 'receipt', 'payment', 'contra', 'journal')),
  ref         TEXT,
  narration   TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('opening', 'pos_bill', 'pos_receipt', 'pos_purchase', 'day_check', 'bank', 'manual')),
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

-- A supplier bill from the POS, as approved there (a resend with the same bill id replaces it; cancelled takes it out).
CREATE TABLE pos_purchases (
  business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  bill_id      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('approved', 'cancelled')),
  vendor       TEXT NOT NULL CHECK (length(trim(vendor)) > 0),
  invoice_no   TEXT,
  bill_day     TEXT NOT NULL CHECK (bill_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  total_paise  INTEGER NOT NULL CHECK (total_paise > 0),
  lines        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(lines)),
  approved_by  TEXT,
  approved_at  INTEGER,
  message_id   TEXT NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (business_id, bill_id)
);
CREATE INDEX pos_purchases_day_idx ON pos_purchases (business_id, bill_day);

CREATE TABLE pos_purchase_messages (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  bill_id     TEXT,
  body        TEXT NOT NULL CHECK (json_valid(body)),
  outcome     TEXT NOT NULL CHECK (outcome IN ('stored', 'rejected')),
  note        TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX pos_purchase_messages_business_idx ON pos_purchase_messages (business_id, received_at);

-- The supplier ledger for a name on the POS bills ("AMANCIO WINES 26-27" → Amancio Wines), kept when the ledger is renamed.
CREATE TABLE supplier_names (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name_key    TEXT NOT NULL CHECK (length(name_key) > 0),
  ledger_id   TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
  PRIMARY KEY (business_id, name_key)
);
