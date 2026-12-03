-- Remembered matches (owner, 3 Dec 2026): a supplier's bill line, as printed, and the stock item someone picked for it, so
-- the next bill from that supplier picks it by itself ("GOLDFLAKE LIGHTS 10'S" from Amancio Wines → Cigarette 350
-- Mild/Gold/Marlboro). Filled each time a bill is received; the latest pick wins. Staff can still change it on the bill.
CREATE TABLE bill_line_matches (
  business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  vendor_key    TEXT NOT NULL,     -- the supplier's name, letters only, lower case ("amanciowines")
  line_key      TEXT NOT NULL,     -- the line as printed, letters and digits only, lower case ("goldflakelights10s")
  stock_item_id TEXT NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (business_id, vendor_key, line_key)
);
