-- Take stock from (owner, 3 Dec 2026): the store a dish's recipe comes out of, apart from the station its KOT prints at.
-- A category's choice applies to its items; an item's own choice wins. Empty: the store of its station, as before.
ALTER TABLE menu_categories ADD COLUMN stock_store_id TEXT REFERENCES stock_stores(id) ON DELETE SET NULL;
ALTER TABLE menu_items ADD COLUMN stock_store_id TEXT REFERENCES stock_stores(id) ON DELETE SET NULL;
