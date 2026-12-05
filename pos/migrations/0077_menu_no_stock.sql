-- Menu items that never take stock (cover charge, delivery, corkage), approved 5 Dec 2026 (owner): ticked "No stock needed"
-- on Stock › Recipes, they leave the "No recipe yet" list and count, Make recipes, and the profit report's "No recipe" count.
ALTER TABLE menu_items ADD COLUMN no_stock INTEGER NOT NULL DEFAULT 0 CHECK (no_stock IN (0, 1));
-- Where a recipe was copied from (Copy recipe from…, 5 Dec 2026, owner): the menu item it came from, shown as
-- "copied from …" until the recipe is changed or deleted. A copy only: later changes to the source do not follow.
ALTER TABLE menu_items ADD COLUMN recipe_from TEXT;
