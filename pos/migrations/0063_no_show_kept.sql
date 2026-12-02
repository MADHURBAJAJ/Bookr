-- Djubo said No Show but the guest is in house here, and reception says Djubo is wrong (owner, 2 Dec 2026): the item is
-- not shown again for that booking.
ALTER TABLE bookings ADD COLUMN dj_no_show_kept_at INTEGER;
