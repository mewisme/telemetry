-- Append-only: the latest row with a status is the current status of an issue.
CREATE TABLE annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product TEXT NOT NULL,
  name TEXT NOT NULL,
  feature TEXT NOT NULL,
  error_code TEXT NOT NULL,
  status TEXT CHECK (status IN ('new', 'needs_info', 'fixed', 'passed', 'ignored')),
  fixed_in TEXT,
  commit_sha TEXT,
  tags TEXT,
  note TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX annotations_issue ON annotations (product, name, feature, error_code, id);
