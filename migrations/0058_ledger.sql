-- Full accounts (owner, 3 Dec 2026): double-entry books, like Tally with Bookr's own screens. The new books start on
-- 1 Dec 2026 with an opening as at 30 Nov. Every voucher's lines add up: Dr = Cr. Old single-entry books stay as they
-- are until the old screens are removed.

-- A ledger sits in one Tally-style group. A system ledger (system_key) is one Bookr posts to by itself.
CREATE TABLE IF NOT EXISTS ledgers (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (length(trim(name)) > 0),
  grp         TEXT NOT NULL CHECK (grp IN ('capital', 'loans', 'current_liabilities', 'duties_taxes', 'sundry_creditors', 'suspense',
                'fixed_assets', 'current_assets', 'cash', 'bank', 'sundry_debtors', 'deposits',
                'sales', 'direct_income', 'indirect_income', 'direct_expenses', 'indirect_expenses')),
  system_key  TEXT,
  account_id  TEXT REFERENCES accounts(id) ON DELETE SET NULL,   -- a cash or bank ledger's account (its statement)
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ledgers_name_key ON ledgers (business_id, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS ledgers_system_key ON ledgers (business_id, system_key) WHERE system_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ledgers_account_key ON ledgers (business_id, account_id) WHERE account_id IS NOT NULL;

-- A voucher, and what it was made from: a POS bill or receipt, the opening, the day check, a bank line, or by hand.
-- One voucher per source, so posting again never doubles it.
CREATE TABLE IF NOT EXISTS vouchers (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  day         TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  type        TEXT NOT NULL CHECK (type IN ('opening', 'sales', 'receipt', 'payment', 'contra', 'journal')),
  ref         TEXT,                                -- bill or receipt number
  narration   TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('opening', 'pos_bill', 'pos_receipt', 'day_check', 'bank', 'manual')),
  source_id   TEXT,
  created_by  TEXT REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS vouchers_source_key ON vouchers (business_id, source_kind, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS vouchers_day_idx ON vouchers (business_id, day);

CREATE TABLE IF NOT EXISTS voucher_lines (
  id          TEXT PRIMARY KEY,
  voucher_id  TEXT NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  ledger_id   TEXT NOT NULL REFERENCES ledgers(id),
  dr_paise    INTEGER NOT NULL DEFAULT 0 CHECK (typeof(dr_paise) = 'integer' AND dr_paise >= 0),
  cr_paise    INTEGER NOT NULL DEFAULT 0 CHECK (typeof(cr_paise) = 'integer' AND cr_paise >= 0),
  party       TEXT,                                -- the guest or credit account, for a debtor line
  note        TEXT,
  CHECK (dr_paise = 0 OR cr_paise = 0)
);
CREATE INDEX IF NOT EXISTS voucher_lines_voucher_idx ON voucher_lines (voucher_id);
CREATE INDEX IF NOT EXISTS voucher_lines_ledger_idx ON voucher_lines (business_id, ledger_id);

-- The POS menu section on each bill item, mapped to a sales ledger. A section not mapped goes to Sales: unmapped.
CREATE TABLE IF NOT EXISTS sales_sections (
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  section     TEXT NOT NULL,
  ledger_id   TEXT REFERENCES ledgers(id) ON DELETE SET NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (business_id, section)
);
