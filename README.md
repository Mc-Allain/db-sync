# DB Sync

A local web app to move individual records between databases (e.g. local → PROD):

- **Browse & export**: tick rows, export them as `INSERT`, `INSERT … skip if exists`, `UPSERT`, `UPDATE … SET` or `DELETE`.
- **Import**: load an exported `.sql` file into a target connection. A dry run shows every row **before and after**, then rolls back. Nothing is written until you confirm.
- **Migrate**: run your migrate command (drizzle, prisma, knex, …) in a project folder against a chosen connection.

Works with PostgreSQL, MySQL / MariaDB and SQLite.

## Run

```
npm install
npm start
```
Open http://localhost:4747 and add a connection:

| Database | URL |
|---|---|
| PostgreSQL | `postgres://user:pass@host:5432/mydb` (add `?sslmode=require` if PROD needs SSL) |
| MySQL / MariaDB | `mysql://user:pass@host:3306/mydb` |
| SQLite | `sqlite:C:/path/to/file.db` |

Try it with the bundled demo: `sqlite:sample/demo.db` (recreate with `node sample/make-sample-db.js`).

## Export / import connections

**Export / import** (top bar) moves saved connections between computers.

- **Export:** tick connections, then save a `.json` file. Protect it with a file password (8+ characters, AES-256 encrypted). You can also leave the database passwords out of the file, or, after confirming, export in plain text.
- **Import:** choose the file and enter its password if it has one. Tick the connections to bring in. For names that already exist, choose **Skip**, **Replace mine** or **Add as a copy**.
  - Imported connections start with **Allow writes off**, unless you tick "Keep Allow writes from the file".
  - If a connection was exported without its password and replaces one pointing at the same database, the password saved here is kept. Otherwise add it with **Edit**.

## Browse & export

1. Pick a table. Filter with **Find by primary key** (`1, 2, 15`) or a raw **WHERE** clause. Click headers to sort.
2. Click rows to select (Shift+click for a range, header checkbox for the page). Double-click a cell to see its full value.
3. Choose the **Action** → **Add to queue…** → pick which columns to include. Optionally set a different target table name.
4. Repeat for other tables/actions. Reorder with ↑ ↓ (e.g. DELETE children before parents).
5. **Generate SQL** → copy or download. **Export now…** skips the queue.

| Action | PostgreSQL | MySQL | SQLite |
|---|---|---|---|
| INSERT | `INSERT INTO` | `INSERT INTO` | `INSERT INTO` |
| INSERT (skip if exists) | `ON CONFLICT DO NOTHING` | `INSERT IGNORE` | `INSERT OR IGNORE` |
| UPSERT | `ON CONFLICT (pk) DO UPDATE` | `ON DUPLICATE KEY UPDATE` | `ON CONFLICT (pk) DO UPDATE` |
| UPDATE | `UPDATE … SET … WHERE pk = …` | same | same |
| DELETE | `DELETE … WHERE pk = …` | same | same |

Exported files contain `-- @dbx` marker comments. Keep them: the importer needs them.

## Related rows (foreign keys)

Foreign keys are detected automatically (PostgreSQL, MySQL, SQLite). Pick a row to open the **Related rows** panel:

- **↑ This row points to:** the rows its foreign keys reference, e.g. an order's customer. A referenced row that doesn't exist is flagged **⚠ Missing**, and an empty foreign key shows as "not set".
- **↓ Rows pointing to this row:** rows in other tables whose foreign keys reference it, e.g. a customer's orders (first 50, with the total).
- Click any related row to see *its* related rows; the breadcrumbs go back. Composite (multi-column) keys, self-references and cross-schema references are supported.

Where it works:
- **Browse & export:** selecting a row (toggle "Show related rows when I select a row").
- **Compare:** clicking a row; A-side rows are looked up in A, B-side rows in B.
- **Import:** clicking a before/after row; looked up in the target. Handy to see if a parent row exists there.

## Compare

1. **Compare** tab → choose **A (source)**, e.g. Local, and **B (target)**, e.g. PROD. ⇄ swaps them.
2. Optionally add a **WHERE** filter (applied to both sides) to limit the rows compared.
   - **Ignore columns in all tables**: e.g. `updated_at, created_at` or wildcards like `*_at`.
   - Inside a table, untick columns to ignore them for that table only (remembered).
   - Ignored columns don't count as differences and aren't included in UPDATEs. INSERTs of missing rows still copy whole rows. Primary key columns can't be ignored.
3. Click a table, or **Compare all tables** for an overview (each table shows *same*, *N diff*, *only in A/B* or an error).
4. A table's result shows:
   - **Changed**: rows in both, A above B, differing cells highlighted
   - **Only in A**: rows missing from B
   - **Only in B**: rows A doesn't have
5. Tick rows → **Generate SQL…** or **Add to export queue**. The SQL makes B match A:
   only in A → `INSERT`, changed → `UPDATE` (changed columns only), only in B → `DELETE`.
   Then run that file through **Import** on B.

Notes: rows are matched by primary key (tables without one can't be compared). Columns that exist on only one side are ignored and listed. Comparing only reads. Up to 200,000 rows per side per table, and the first 500 rows per section are shown; use WHERE to narrow larger tables.

## Import

1. Edit the target connection and turn on **Allow writes** (off by default; browsing is always read-only).
2. **Import** tab → choose the target, load the `.sql` file (or paste it) → **Dry run**.
3. Review: each statement shows the rows **BEFORE / AFTER** (changed cells highlighted), **NEW** rows and rows to **DELETE**, plus warnings such as "expected 1 row, 50 would be affected".
4. Type the connection name (e.g. `PROD`) → **Execute**.

How it stays safe:
- Only files exported by this tool are accepted. A statement without its marker, or one that doesn't match it (different table or action, an extra statement added by hand), is rejected.
- The file's database type must match the target.
- The dry run runs everything in a transaction and rolls it back.
- Execute runs everything in **one transaction**. If any statement fails, or affects a different number of rows than in the preview (the target changed meanwhile), everything is rolled back.
- Row locks wait at most 5 seconds instead of hanging.
- Not undone by a rollback: Postgres sequences still advance, and triggers that call outside systems still fire during the dry run.

## Migrate

1. The target connection needs **Allow writes**.
2. **Migrate** tab → choose the target, the project folder (**Browse…**), and the command, e.g. `npx drizzle-kit migrate` or `npx prisma migrate deploy`.
3. The connection URL is passed in an environment variable (default `DATABASE_URL`, changeable). It overrides the folder's `.env` for tools that use dotenv; a tool that reads the URL from its own config file may still use that, so check your config.
4. Type the connection name → **Run**. Output streams live; **Stop** kills the command (a migration stopped halfway can leave the DB partly migrated).

## Backup & restore

Whole-database backups as `.sql` files. **Fully built in**: no PostgreSQL or MySQL software needs to be installed.

**Back up:** pick a connection and what to include (schema + data, schema only, data only).
- Tick **Drop existing objects first** to make a file that can restore over an existing database. Without it, the file is meant for an empty database.
- Postgres only: optionally limit the backup to some schemas, e.g. `public, app`.
- Files are saved in the `backups/` folder (git-ignored), where you can download, restore or delete them. You can also upload a `.sql` file.

**Restore:** choose a backup, then a write-enabled target.
- You see the target's current tables and row counts first.
- Type the connection name to confirm. By default the target is backed up first, so a restore can be undone.
- Afterwards you get row counts per table, before and after.
- Postgres and SQLite restores run as one transaction: any error undoes everything. MySQL can't undo table changes, so a failed MySQL restore can be partial; use the safety backup to recover.

**What a backup contains:**

| | PostgreSQL | MySQL | SQLite |
|---|---|---|---|
| Tables, columns, defaults, keys, constraints, indexes | ✓ | ✓ | ✓ |
| Data (one consistent snapshot on Postgres) | ✓ | ✓ | ✓ |
| Views | ✓ (+ materialized views) | ✓ | ✓ |
| Sequences with their current values, identity and generated columns | ✓ | ✓ (AUTO_INCREMENT) | ✓ |
| Functions/procedures and triggers | ✓ | ✓ | ✓ (triggers) |
| Schemas, extensions, enums, domains, composite types, partitions, row-level security policies, comments | ✓ | n/a | n/a |
| Owners, GRANTs, roles | not included (like `pg_dump --no-owner --no-privileges`) | not included | n/a |

Files made by other tools (`pg_dump`, `mysqldump`) can be restored too, but that needs `psql` / `mysql` installed (found automatically, or set `DBX_PG_BIN` / `DBX_MYSQL_BIN`). Restoring to an older server version than the backup came from can fail on newer syntax.

## Security

- Listens on `127.0.0.1` only, and every API call needs a token embedded in the page, so other websites open in your browser can't call it (it can write to databases and run commands).
- Connection URLs (with passwords) are stored in plain text in `data/connections.json` on your machine. It's git-ignored.
- Always review the dry run before executing on production.
