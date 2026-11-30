-- The default UPI account of each billing name (owner, 30 Nov 2026): a bill, receipt or advance in that name has it picked
-- by itself ("QR paid into"); a name with one active UPI account needs none set.
ALTER TABLE billing_entities ADD COLUMN default_pay_account_id TEXT REFERENCES pay_accounts(id);
