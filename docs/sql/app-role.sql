-- Least-privilege runtime role (docs/DEPLOY.md, ADR-020).
--
-- The OWNER role (the one that ran the migrations) can disable triggers; the app must not be
-- able to. Run this once as the owner, after migrations, then give the API a connection string
-- for `dispute_desk_app` and keep the owner's string only for migrations.
--
--   psql "$OWNER_DATABASE_URL" -v app_password='<hex password>' -f docs/sql/app-role.sql
--
-- (:'app_password' below makes psql quote the value safely.)

CREATE ROLE dispute_desk_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO dispute_desk_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dispute_desk_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dispute_desk_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO dispute_desk_app;

-- The migration bookkeeping table is read-only for the app (/readyz only needs SELECT);
-- writing to it could make the next startup re-run or refuse migrations.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON pgmigrations FROM dispute_desk_app;

-- Tables created by future migrations get the same grants. Default privileges apply to objects
-- created by the role that runs this file, so run future migrations as that same owner role.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dispute_desk_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO dispute_desk_app;

-- UPDATE/DELETE grants do not weaken anything: the immutability triggers still refuse them on
-- postings, journal entries, accounts and audit events, and this role cannot disable triggers
-- (it is not the owner) or set session_replication_role (it is not a superuser).
