-- Run once as a superuser. Creates a login that can read PostgreSQL's monitoring views and nothing else.
-- pg_monitor (built into PostgreSQL 10+) grants read access to pg_stat_* views, settings and sizes;
-- it cannot read your tables or change anything.

CREATE ROLE dba_checkup LOGIN PASSWORD 'choose-a-strong-password';
GRANT pg_monitor TO dba_checkup;
ALTER ROLE dba_checkup SET default_transaction_read_only = on;
ALTER ROLE dba_checkup SET statement_timeout = '10s';
ALTER ROLE dba_checkup CONNECTION LIMIT 3;

-- For each database you want checked:
GRANT CONNECT ON DATABASE your_database TO dba_checkup;

-- Optional, for the top_queries check (needs pg_stat_statements in shared_preload_libraries and a restart):
-- \c your_database
-- CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
