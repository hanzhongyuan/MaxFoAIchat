#!/bin/sh
# The official postgres image only calls this on a new, empty database.
# Run in a subshell because the entrypoint may source this file.
(
  set -eu
  if [ "$POSTGRES_USER" = maxfo ]; then exit 0; fi
  : "${MAXFO_APP_PASSWORD:?Set application password}"
  psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password MAXFO_APP_PASSWORD
BEGIN;
CREATE ROLE maxfo LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'app_password';
GRANT USAGE, CREATE ON SCHEMA public TO maxfo;
COMMIT;
SQL
)
