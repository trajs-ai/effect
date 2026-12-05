-- Shared SQL fixture for integration smoke tests.
-- Kept as a file so a test can pin "load this script, then assert the state"
-- without embedding multi-line SQL in TypeScript.
create table fixture_rows (id integer, label varchar);
insert into fixture_rows values (1, 'duck'), (2, 'goose');
