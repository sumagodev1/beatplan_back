-- Runs once when the postgres container volume is first created.
CREATE DATABASE beatplan_test;
\c beatplan
CREATE EXTENSION IF NOT EXISTS postgis;
\c beatplan_test
CREATE EXTENSION IF NOT EXISTS postgis;
