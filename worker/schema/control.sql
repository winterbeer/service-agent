-- Control database (D1). Shared settings only: no ticket memory lives here.
-- Ticket memory lives in one Durable Object per branch.

CREATE TABLE IF NOT EXISTS branches (
  code               TEXT PRIMARY KEY,          -- 'DEL', 'BLR', ...
  name               TEXT NOT NULL,
  coordinator        TEXT,                      -- who answers the questions
  escalation_to      TEXT,                      -- after 3 unclear tries (e.g. Service Head)
  daily_sheet_url    TEXT,                      -- the branch's Google Sheet
  voice_token_sha256 TEXT,                      -- hash of the coordinator's link token
  daily_question_cap INTEGER NOT NULL DEFAULT 15,
  max_tries          INTEGER NOT NULL DEFAULT 3,
  active             INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS engineers (
  name        TEXT NOT NULL,                    -- as it appears in CRM / daily sheet (lower-cased)
  branch_code TEXT NOT NULL REFERENCES branches(code),
  PRIMARY KEY (name, branch_code)
);

CREATE TABLE IF NOT EXISTS cities (
  city        TEXT NOT NULL,                    -- lower-cased spelling variant
  branch_code TEXT NOT NULL REFERENCES branches(code),
  PRIMARY KEY (city, branch_code)
);

-- Example seed data (fictional). Replace with your own branch, engineers and cities.
-- The voice token hash is set from the admin page ("Create a new coordinator voice link").
INSERT OR IGNORE INTO branches (code, name, coordinator, escalation_to, daily_sheet_url, daily_question_cap, max_tries)
VALUES ('DEL', 'Northtown', 'Branch coordinator', 'Service Head',
        'https://docs.google.com/spreadsheets/d/<YOUR_SHEET_ID>/edit', 15, 3);

INSERT OR IGNORE INTO engineers (name, branch_code) VALUES
 ('engineer one','DEL'),('engineer two','DEL'),('engineer three','DEL'),
 ('electronic dept','DEL'),('motor dept','DEL');

INSERT OR IGNORE INTO cities (city, branch_code) VALUES
 ('northtown','DEL'),('north town','DEL'),('eastville','DEL'),('westfield','DEL');
