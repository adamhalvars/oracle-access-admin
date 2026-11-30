-- Creates the account Oracle Access Admin signs in with.
--
-- Run as a DBA (e.g. SYSTEM) in the database or PDB the app should manage:
--   sqlplus system@//dbhost:1521/HRPDB @sql/create-admin-account.sql
--
-- With multitenant, run it in each PDB and point the app at the PDB's service
-- (not CDB$ROOT). Change the password before you run it.

CREATE USER access_admin IDENTIFIED BY "Change-me-1234567"
  PROFILE DEFAULT
  ACCOUNT UNLOCK;

-- Sign in and read the data dictionary (DBA_USERS, DBA_ROLE_PRIVS, DBA_TAB_PRIVS …).
-- These two alone are enough for a read-only connection: matrix, report and guide work,
-- but the app cannot change anything.
GRANT CREATE SESSION TO access_admin;
GRANT SELECT_CATALOG_ROLE TO access_admin;

-- Manage users and roles.
GRANT CREATE USER, ALTER USER, DROP USER TO access_admin;
GRANT CREATE ROLE, DROP ANY ROLE TO access_admin;

-- Grant and revoke roles, system privileges and object privileges on other schemas.
-- NOTE: together these are effectively full control of the database, just like DBA.
-- Protect connections.json accordingly.
GRANT GRANT ANY ROLE, GRANT ANY PRIVILEGE, GRANT ANY OBJECT PRIVILEGE TO access_admin;

-- Oracle 23ai and later: schema privileges on other users' schemas need
-- GRANT ANY SCHEMA (GRANT ANY PRIVILEGE above also covers it).
-- GRANT GRANT ANY SCHEMA TO access_admin;

-- Optional: no expiry for the service account's password, so the app does not stop working.
-- CREATE PROFILE access_admin_profile LIMIT PASSWORD_LIFE_TIME UNLIMITED;
-- ALTER USER access_admin PROFILE access_admin_profile;
