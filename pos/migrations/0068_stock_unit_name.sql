-- Units the business names itself (owner, 3 Dec 2026): cigarettes are counted in packets (a box of 20). "Counted in" was
-- ml, pcs or g only. A unit of its own (packet, stick, sachet) is kept here; the item's unit column then stays 'pcs', so
-- every existing rule keeps working. Empty for ml, g and pcs. The table is not rebuilt: stock moves, recipes and counts
-- point at it.
ALTER TABLE stock_items ADD COLUMN unit_name TEXT CHECK (unit_name IS NULL OR (length(unit_name) BETWEEN 1 AND 15 AND unit_name = lower(unit_name) AND unit_name NOT IN ('ml', 'g', 'pcs')));
