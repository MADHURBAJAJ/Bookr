-- More people in a room or bed than the one who checked in (approved 5 Dec 2026, owner): each extra person with a name,
-- phone and ID (last 4 only, as at check-in), and the extra bed or mattress charged at the desk, one row per night with
-- its own price. A night's charge goes on the room bill when that night's shift begins.
CREATE TABLE stay_people (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  stay_id     TEXT NOT NULL REFERENCES stays(id),
  name        TEXT NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 80),
  phone       TEXT,
  id_docs     TEXT CHECK (id_docs IS NULL OR json_valid(id_docs)),   -- [{type, last4}]
  from_day    TEXT NOT NULL,
  extra_bed   INTEGER NOT NULL DEFAULT 0 CHECK (extra_bed IN (0, 1)),
  added_by    TEXT REFERENCES staff(id) ON DELETE SET NULL,
  added_at    INTEGER NOT NULL,
  left_at     INTEGER
);
CREATE INDEX stay_people_stay_idx ON stay_people (stay_id);

CREATE TABLE extra_bed_nights (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  stay_id     TEXT NOT NULL REFERENCES stays(id),
  person_id   TEXT REFERENCES stay_people(id),
  night       TEXT NOT NULL CHECK (night GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  price_paise INTEGER NOT NULL CHECK (typeof(price_paise) = 'integer' AND price_paise > 0),
  entry_id    TEXT,                -- the room bill line, once the night has begun
  removed_at  INTEGER,             -- not used (taken off, or the guest left first)
  by_staff    TEXT REFERENCES staff(id) ON DELETE SET NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX extra_bed_nights_stay_idx ON extra_bed_nights (stay_id);
CREATE INDEX extra_bed_nights_due_idx ON extra_bed_nights (business_id, night) WHERE entry_id IS NULL AND removed_at IS NULL;
CREATE UNIQUE INDEX extra_bed_nights_one ON extra_bed_nights (stay_id, coalesce(person_id, ''), night) WHERE removed_at IS NULL;
