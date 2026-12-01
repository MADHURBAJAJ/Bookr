-- Card slips in Payment proof (approved 1 Dec 2026, mock "Card slips in Payment proof"). Card bills and card receipts join
-- the desk list beside UPI; staff tick what one swipe paid and photograph the slip. Matching is the same as UPI (within
-- ₹50 is a round-off). Columns only: every existing screenshot and tick is UPI.
-- mode: what the photo proves. A bill paid part UPI, part card is listed once for each, so each tick says which part.
ALTER TABLE proof_uploads ADD COLUMN mode TEXT NOT NULL DEFAULT 'upi' CHECK (mode IN ('upi', 'card'));
ALTER TABLE proof_uploads ADD COLUMN card_approval TEXT;   -- read from the slip: the approval (auth) code
ALTER TABLE proof_uploads ADD COLUMN card_last4 TEXT;      -- read from the slip: the card's last 4 digits
ALTER TABLE proof_links ADD COLUMN mode TEXT NOT NULL DEFAULT 'upi' CHECK (mode IN ('upi', 'card'));
