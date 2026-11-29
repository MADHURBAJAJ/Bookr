-- Bills for Bookr's reconciliation (owner, 29 Nov 2026): two new kinds of message to Bookr. bill_open: a bill printed but
-- not paid when its shift closes. bill_changed: a bill printed again (reprint), or billed again after a void (the old
-- bill and amount, the new ones, who, when and why). SQLite cannot change a CHECK in place, so the outbox is rebuilt with
-- the same rows; no message changes.
CREATE TABLE outbox_new (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bill_settled', 'bill_void', 'receipt', 'shift_closed', 'drawer_out', 'credit_note', 'bill_open', 'bill_changed')),
  body        TEXT NOT NULL CHECK (json_valid(body)),
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
);
INSERT INTO outbox_new SELECT id, business_id, kind, body, created_at, sent_at, attempts, last_error FROM outbox;
DROP TABLE outbox;
ALTER TABLE outbox_new RENAME TO outbox;
CREATE INDEX outbox_pending_idx ON outbox (business_id, sent_at);
