-- Slips the Windows app could not print (owner, 4 Dec 2026): each failure the counter saw ("Not printed"), with the slip's
-- name, the printer and the reason, so a printing problem can be looked into afterwards. Only a note; nothing depends on it.
CREATE TABLE print_failures (
  id          TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  device_id   TEXT,
  staff_id    TEXT,
  at          INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('bill', 'kot', 'report', 'warn')),
  station     TEXT,
  label       TEXT,
  printer     TEXT,
  error       TEXT NOT NULL
);
CREATE INDEX print_failures_biz_at ON print_failures (business_id, at);
