// Creates sample/demo.db so you can try the app without your own database.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
const file = new URL('./demo.db', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
fs.rmSync(file, { force: true });
const db = new DatabaseSync(file);
db.exec(`
create table users (id integer primary key, name text not null, email text unique, is_active integer default 1,
  balance real, created_at text, settings json, avatar blob,
  name_upper text generated always as (upper(name)) virtual);
create table order_items (order_id integer, line_no integer, sku text, qty integer, primary key (order_id, line_no));
create table audit_log (at text, message text);
create view active_users as select * from users where is_active = 1;
insert into users (id, name, email, is_active, balance, created_at, settings, avatar) values
 (1, 'Alice', 'alice@example.com', 1, 120.5, '2026-01-02 10:00:00', '{"theme":"dark"}', x'cafe'),
 (2, 'Bob O''Brien', 'bob@example.com', 0, null, '2026-02-03 11:30:00', null, null),
 (3, 'Chloé', 'chloe@example.com', 1, 9007199254740993, '2026-03-04 09:15:00', '{"tags":["a","b"]}', null);
insert into order_items values (100, 1, 'SKU-1', 2), (100, 2, 'SKU-2', 1), (101, 1, 'SKU-1', 5);
insert into audit_log values ('2026-01-01', 'created'), ('2026-01-02', null);
`);
console.log('Created', file);
