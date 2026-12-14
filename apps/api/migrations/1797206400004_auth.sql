-- Up Migration

-- ---------------------------------------------------------------------------------------------
-- Admin authentication: one (or a few) admin users with argon2id password hashes, and
-- server-side sessions referenced by an httpOnly cookie. Only a SHA-256 hash of the session
-- token is stored, so a database leak does not hand out live sessions.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE admin_users (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username      text        NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_.-]{3,64}$'),
  password_hash text        NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash bytea       PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id    bigint      NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
  -- Synchronizer CSRF token: returned to the client in JSON, required in X-CSRF-Token on writes.
  csrf_token text        NOT NULL CHECK (length(csrf_token) >= 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT sessions_expiry_after_creation CHECK (expires_at > created_at)
);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- Down Migration

DROP TABLE sessions;
DROP TABLE admin_users;
