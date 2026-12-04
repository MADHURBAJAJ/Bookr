-- Proof to book (owner, 4 Dec 2026, approved mock and the new table): where a payment screenshot and what staff ticked
-- differ, a person books the difference against UPI to clear (or Card to clear). Booked differences are journals with the
-- source 'day_check' (owner chose it over a new mark, so vouchers is not copied). Round-offs of a day share one journal.
CREATE TABLE proof_books (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  upload_id   TEXT NOT NULL REFERENCES proof_uploads(id) ON DELETE CASCADE,
  voucher_id  TEXT REFERENCES vouchers(id) ON DELETE CASCADE,   -- NULL: skipped
  paise       INTEGER NOT NULL,                                 -- the difference when booked: came − ticked
  note        TEXT,
  done_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  done_at     INTEGER NOT NULL,
  PRIMARY KEY (business_id, upload_id),
  CHECK (voucher_id IS NOT NULL OR length(trim(coalesce(note, ''))) > 0)
);
CREATE INDEX proof_books_voucher_idx ON proof_books (voucher_id);

-- "Next time, staff reason <reason> with <less|more> coming is always this ledger" (owner approved 4 Dec 2026, as Cash to
-- book's rules): checked first when suggesting.
CREATE TABLE proof_rules (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL CHECK (length(reason) > 0),
  direction   TEXT NOT NULL CHECK (direction IN ('less', 'more')),
  ledger_id   TEXT NOT NULL REFERENCES ledgers(id) ON DELETE CASCADE,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (business_id, reason, direction)
);
