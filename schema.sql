CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient TEXT NOT NULL,
  sender TEXT,
  subject TEXT,
  body TEXT,
  otp TEXT,
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_recipient_time
  ON messages (recipient, received_at DESC);
