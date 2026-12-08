CREATE TABLE signup_invites (
    email TEXT PRIMARY KEY CHECK (email = lower(trim(email))),
    expires_at TEXT NOT NULL CHECK (julianday(expires_at) IS NOT NULL),
    redeemed_at TEXT
) STRICT;

CREATE TABLE email_login_challenges (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    code_digest TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    consumed_at TEXT,
    created_at TEXT NOT NULL
) STRICT;

CREATE INDEX email_login_challenges_email_created ON email_login_challenges (email, created_at);
CREATE INDEX email_login_challenges_created ON email_login_challenges (created_at);

CREATE TABLE email_login_sessions (
    token_digest TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
) STRICT;

CREATE INDEX email_login_sessions_expires ON email_login_sessions (expires_at);
