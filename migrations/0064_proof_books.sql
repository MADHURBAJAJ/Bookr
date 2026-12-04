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
