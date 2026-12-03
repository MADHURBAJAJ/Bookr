-- Bank to book (owner, 3 Dec 2026): money out of the bank booked straight from the statement into the new books.
-- A Payment voucher (Dr the expense, Cr the bank) or a Contra (to an own account) covers one or more bank lines (the
-- day's UPI charges together). A line can also be skipped with a note. Undoing the voucher puts its lines back.
CREATE TABLE IF NOT EXISTS bank_row_books (
  bank_row_id TEXT PRIMARY KEY REFERENCES bank_rows(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  voucher_id  TEXT REFERENCES vouchers(id) ON DELETE CASCADE,   -- NULL: skipped
  note        TEXT,
  done_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  done_at     INTEGER NOT NULL,
  CHECK (voucher_id IS NOT NULL OR length(trim(coalesce(note, ''))) > 0)
);
CREATE INDEX IF NOT EXISTS bank_row_books_voucher_idx ON bank_row_books (voucher_id);

-- "Next time, this UPI ID (or card shop) is this ledger": checked first when suggesting.
CREATE TABLE IF NOT EXISTS ledger_rules (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  match_kind  TEXT NOT NULL CHECK (match_kind IN ('vpa', 'shop')),
  match_key   TEXT NOT NULL CHECK (length(match_key) > 0),   -- lower case
  ledger_id   TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (business_id, match_kind, match_key)
);
