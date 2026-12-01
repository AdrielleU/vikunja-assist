-- vikunja-db, first start only: the postgres image runs /docker-entrypoint-initdb.d
-- when the data dir is empty, as POSTGRES_USER in POSTGRES_DB (vikunja/vikunja).
-- An existing database needs this run once by hand: README, Notes, "unaccent".
--
-- unaccent makes Vikunja's search accent-insensitive ("cafe" finds "café",
-- Vikunja >= 2.8.0). Every Vikunja process probes for it once at start with
-- SELECT unaccent('a') -- the server, and each `vikunja healthcheck` run (every
-- 10 s) -- so without it Postgres logs "function unaccent(unknown) does not
-- exist" about 330 times an hour. Ships with the postgres image (contrib).
CREATE EXTENSION IF NOT EXISTS unaccent;
