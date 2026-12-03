-- Bar purchases from the Staff app (owner, 3 Dec 2026): who received a supplier bill on a phone. Phone users are kept in
-- servers, not staff, so a purchase made on the phone names the phone person here (by_staff stays NULL for it).
ALTER TABLE purchase_bills ADD COLUMN by_server TEXT REFERENCES servers(id) ON DELETE SET NULL;
ALTER TABLE stock_moves ADD COLUMN by_server TEXT REFERENCES servers(id) ON DELETE SET NULL;
