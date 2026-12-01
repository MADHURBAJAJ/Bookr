-- Possible duplicate bookings (owner, 1 Dec 2026): the same guest, the same dates, two rooms, made close together. Someone
-- at the desk checked and both are real ("Checked, keep both"): the note stops. Set on both bookings of the pair.
ALTER TABLE bookings ADD COLUMN dup_ok_at INTEGER;
ALTER TABLE bookings ADD COLUMN dup_ok_by TEXT REFERENCES staff(id) ON DELETE SET NULL;
