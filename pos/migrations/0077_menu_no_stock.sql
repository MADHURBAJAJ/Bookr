-- Menu items that never take stock (cover charge, delivery, corkage), approved 5 Dec 2026 (owner): ticked "No stock needed"
-- on Stock › Recipes, they leave the "No recipe yet" list and count, Make recipes, and the profit report's "No recipe" count.
ALTER TABLE menu_items ADD COLUMN no_stock INTEGER NOT NULL DEFAULT 0 CHECK (no_stock IN (0, 1));
