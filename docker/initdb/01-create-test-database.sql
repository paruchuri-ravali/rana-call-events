-- Runs once, on first container start, as the superuser defined by POSTGRES_USER.
-- Integration tests use a separate database so they can never touch dev data.
CREATE DATABASE rana_call_events_test;
