-- Sub-ledgers (owner, 3 Dec 2026): any ledger can sit under another, up to three levels below its group, and always in
-- its parent's group ("Bajaj family (capital) › Bajaj withdrawals › Delhi interest"). A parent shows its own entries and
-- the total of the ledgers under it.
ALTER TABLE ledgers ADD COLUMN parent_id TEXT REFERENCES ledgers(id);
-- The old expense head a ledger was made from, so a renamed or moved ledger is not made again from the head.
ALTER TABLE ledgers ADD COLUMN head_id TEXT REFERENCES heads(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ledgers_parent_idx ON ledgers (parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS ledgers_head_key ON ledgers (business_id, head_id) WHERE head_id IS NOT NULL;
UPDATE ledgers SET head_id = (SELECT min(h.id) FROM heads h WHERE h.business_id = ledgers.business_id AND h.type = 'expense'
    AND lower(trim(h.name)) = lower(ledgers.name))
  WHERE system_key IS NULL AND account_id IS NULL;
