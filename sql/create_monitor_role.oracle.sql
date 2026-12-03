-- Run once as a DBA, connected to the database (or pluggable database) you want checked.
-- Creates a login that can read Oracle's data dictionary and v$ views and nothing else:
-- it cannot read your application tables, and it cannot change anything.

CREATE USER dba_checkup IDENTIFIED BY "choose-a-strong-password";
GRANT CREATE SESSION TO dba_checkup;
GRANT SELECT_CATALOG_ROLE TO dba_checkup;

-- Optional: keep it small. SESSIONS_PER_USER needs RESOURCE_LIMIT = TRUE (the default since 12c).
-- CREATE PROFILE dba_checkup_profile LIMIT SESSIONS_PER_USER 3 IDLE_TIME 30;
-- ALTER USER dba_checkup PROFILE dba_checkup_profile;

-- Licensing note: the checks read only views included with every Oracle Database license.
-- They never query AWR or ASH (DBA_HIST_*, V$ACTIVE_SESSION_HISTORY) or SQL Monitor,
-- which need the Diagnostics or Tuning Pack.
