-- A guest who changes room category on arrival (owner, 2 Dec 2026): reception marks the OTA booking No Show in Djubo, takes
-- the difference and makes a new Direct booking. Djubo's No Show email is recorded on the booking (dj_no_show_at); when a
-- Direct booking for the same guest, same check-in day, was made within 30 minutes of it, the OTA booking is "upgraded on
-- arrival" to it (upgraded_to, upgraded_at): off Arrivals, its bed free, and its money on the new room's bill.
ALTER TABLE bookings ADD COLUMN dj_no_show_at INTEGER;
ALTER TABLE bookings ADD COLUMN upgraded_to TEXT;
ALTER TABLE bookings ADD COLUMN upgraded_at INTEGER;
CREATE INDEX bookings_upgraded_to ON bookings (upgraded_to) WHERE upgraded_to IS NOT NULL;
