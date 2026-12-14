-- Least-privilege runtime role (docs/DEPLOY.md, ADR-020).
--
-- The OWNER role (the one that ran the migrations) can disable triggers; the app must not be
-- able to. Run this once as the owner, after migrations, then give the API a connection string
-- for `dispute_desk_app` and keep the owner's string only for migrations.
--
--   psql "$OWNER_DATABASE_URL" -v app_password="'a-long-random-password'" -f docs/sql/app-role.sql

CREATE ROLE dispute_desk_app LOGIN PASSWORD :app_password NOSUPERUSER NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO dispute_desk_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dispute_desk_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dispute_desk_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO dispute_desk_app;

-- Tables created by future migrations get the same grants.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dispute_desk_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO dispute_desk_app;

-- UPDATE/DELETE grants do not weaken anything: the immutability triggers still refuse them on
-- postings, journal entries, accounts and audit events, and this role cannot disable triggers
-- (it is not the owner) or set session_replication_role (it is not a superuser).
