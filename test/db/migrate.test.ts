import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../../src/db/connection.js";
import { migrate, SCHEMA_VERSION } from "../../src/db/migrate.js";
import { AppError } from "../../src/errors.js";

describe("migrate", () => {
  let db: DB;

  afterEach(async () => {
    if (db) await db.close();
  });

  it("creates the schema on first run", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    const rows = await db.all(
      "SELECT name AS table_name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    );
    const tables = rows.map((r) => r.table_name);
    assert.ok(tables.includes("projects"));
    assert.ok(tables.includes("tickets"));
    assert.ok(tables.includes("tags"));
    assert.ok(tables.includes("ticket_tags"));
    assert.ok(tables.includes("ticket_tag_changes"));
    assert.ok(tables.includes("ticket_revisions"));
    assert.ok(tables.includes("tag_revisions"));
  });

  it("is idempotent on second run", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await migrate(db);
    const rows = await db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'"
    );
    assert.equal(rows.length, 1);
  });

  async function tables(): Promise<string[]> {
    const rows = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    return rows.map((r) => r.name);
  }

  it("marks new databases as rewelo databases", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    const [row] = await db.all<{ application_id: number }>("PRAGMA application_id");
    assert.equal(row.application_id, 0x52574c4f); // "RWLO"
  });

  it("refuses a foreign database without touching it", async () => {
    db = await DB.open(":memory:");
    await db.exec("CREATE TABLE tickets (x); INSERT INTO tickets VALUES (1);");

    await assert.rejects(migrate(db), AppError);
    await assert.rejects(migrate(db), /not a rewelo database/);
    assert.deepEqual(await tables(), ["tickets"]);
  });

  it("refuses a foreign database with only views, or only its own user_version", async () => {
    db = await DB.open(":memory:");
    await db.exec("CREATE VIEW settings AS SELECT 1 AS theme");
    await assert.rejects(migrate(db), /not a rewelo database/);
    assert.deepEqual(await tables(), []);
    await db.close();

    db = await DB.open(":memory:");
    await db.exec("PRAGMA user_version = 7");
    await assert.rejects(migrate(db), /not a rewelo database/);
    assert.deepEqual(await tables(), []);
  });

  it("refuses a foreign database with a same-named projects table", async () => {
    db = await DB.open(":memory:");
    await db.exec("CREATE TABLE projects (pid, label)");

    await assert.rejects(migrate(db), /not a rewelo database/);
  });

  // Versions before 4 have neither the event_order table nor its triggers
  async function dropEventOrder(): Promise<void> {
    const triggers = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger'");
    for (const { name } of triggers) await db.exec(`DROP TRIGGER ${name}`);
    await db.exec("DROP TABLE event_order");
  }

  // The schema as first released with SQLite, before application_id and
  // user_version existed.
  async function simulateVersion1(markApplicationId: boolean): Promise<void> {
    await migrate(db);
    await dropEventOrder();
    await db.exec(`DROP TABLE ticket_deletions; DROP TABLE ticket_comments; PRAGMA user_version = 0;`);
    if (!markApplicationId) await db.exec("PRAGMA application_id = 0");
  }

  it("accepts an unmarked database created by an earlier SQLite build", async () => {
    db = await DB.open(":memory:");
    await simulateVersion1(false);

    await migrate(db);
    const [row] = await db.all<{ application_id: number }>("PRAGMA application_id");
    assert.equal(row.application_id, 0x52574c4f);
    assert.ok((await tables()).includes("ticket_deletions"));
  });

  it("upgrades a marked version 1 database", async () => {
    db = await DB.open(":memory:");
    await simulateVersion1(true);

    await migrate(db);
    assert.ok((await tables()).includes("ticket_deletions"));
    const [row] = await db.all<{ user_version: number }>("PRAGMA user_version");
    assert.equal(row.user_version, SCHEMA_VERSION);
  });

  it("creates new databases at the current schema version", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    const [row] = await db.all<{ user_version: number }>("PRAGMA user_version");
    assert.equal(row.user_version, SCHEMA_VERSION);
  });

  it("orders existing history rows when adding the event order", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (id, project_id, title, created_at) VALUES (1, 1, 'A', '2026-01-02T00:00:00.000Z');
      INSERT INTO ticket_deletions (project_id, ticket_id, title, deleted_at) VALUES (1, 9, 'Gone', '2026-01-01T00:00:00.000Z');
      ALTER TABLE ticket_deletions DROP COLUMN created_at;
      PRAGMA user_version = 3;`);
    await dropEventOrder();

    await migrate(db);
    const rows = await db.all<{ source: string }>("SELECT source FROM event_order ORDER BY seq");
    assert.deepEqual(rows.map((r) => r.source), ["deletion", "ticket"]);
    await db.run("INSERT INTO tickets (project_id, title) VALUES (1, 'B')");
    assert.equal((await db.all("SELECT 1 FROM event_order")).length, 3);
  });

  it("adds the creation time to deletion records", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec("ALTER TABLE ticket_deletions DROP COLUMN created_at; PRAGMA user_version = 4;");

    await migrate(db);
    const columns = await db.all<{ name: string }>("PRAGMA table_info(ticket_deletions)");
    assert.ok(columns.some((c) => c.name === "created_at"));
  });

  it("collapses spaces in titles stored before 0.5.1, numbering clashes", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (project_id, title) VALUES (1, 'a b'), (1, 'a  b'), (1, 'c\u00A0 d');
      PRAGMA user_version = 5;`);

    await migrate(db);
    const rows = await db.all<{ title: string }>("SELECT title FROM tickets ORDER BY id");
    assert.deepEqual(rows.map((r) => r.title), ["a b", "a b (2)", "c d"]);
    // the renames are in the tickets' history
    const revisions = await db.all<{ title: string }>("SELECT title FROM ticket_revisions ORDER BY id");
    assert.deepEqual(revisions.map((r) => r.title), ["a  b", "c\u00A0 d"]);
  });

  it("says a read-only database of an older version needs write access once", { skip: process.getuid?.() === 0 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rw-ro-"));
    const path = join(dir, "old.db");
    db = await DB.open(path);
    await migrate(db);
    await db.exec(`PRAGMA journal_mode = DELETE; PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    await db.close();
    chmodSync(path, 0o444);

    db = await DB.open(path);
    try {
      await assert.rejects(migrate(db), /schema version \d+ and is read-only; open it once with write access/);
    } finally {
      await db.close();
      db = undefined as unknown as DB;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps titles within 500 characters when numbering clashes, and shortens longer ones", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    const long = "x".repeat(497);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (project_id, title) VALUES (1, '${long} y'), (1, '${long}  y'), (1, '${"z".repeat(503)}');
      PRAGMA user_version = 5;`);

    await migrate(db);
    const rows = await db.all<{ title: string }>("SELECT title FROM tickets ORDER BY id");
    assert.deepEqual(rows.map((r) => r.title.length), [499, 500, 500]);
    assert.ok(rows[1].title.endsWith(" (2)"));
  });

  it("doesn't leave a space at the end of a shortened title, and trims titles version 8 left so", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (project_id, title) VALUES (1, '${"a".repeat(499)} ccc');
      PRAGMA user_version = 7;`);
    await migrate(db);
    const [row] = await db.all<{ title: string }>("SELECT title FROM tickets");
    assert.equal(row.title, "a".repeat(499));

    await db.exec(`UPDATE tickets SET title = 'b '; PRAGMA user_version = 9;`);
    await migrate(db);
    const [trimmed] = await db.all<{ title: string }>("SELECT title FROM tickets");
    assert.equal(trimmed.title, "b");

    // Titles of only spaces get a placeholder, numbered like any clash
    await db.exec(`INSERT INTO tickets (project_id, title) VALUES (1, '  '), (1, ' ');
      UPDATE tickets SET title = '   ' WHERE title = 'b'; PRAGMA user_version = 9;`);
    await migrate(db);
    const blank = await db.all<{ title: string }>("SELECT title FROM tickets ORDER BY id");
    assert.deepEqual(blank.map((r) => r.title), ["Untitled", "Untitled (2)", "Untitled (3)"]);
  });

  it("renames titles and project names that today's rules reject, so their export imports again", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'My  Project'), (2, 'My Project'), (3, 'Café/Ops'), (4, '..'), (5, '#1 backlog'), (6, '@team');
      INSERT INTO tickets (project_id, title) VALUES
        (1, '.'), (1, '..'), (1, 'line' || char(10) || 'sep'), (1, 'x' || char(8203) || 'y'),
        (1, 'rtl' || char(8238) || 'txt'), (1, 'bad' || char(65533) || 'utf'), (1, char(8205)),
        (1, 'fine 👨‍👩‍👧'), (1, 'line sep');
      PRAGMA user_version = 10;`);

    await migrate(db);
    const titles = await db.all<{ title: string }>("SELECT title FROM tickets ORDER BY id");
    assert.deepEqual(titles.map((r) => r.title), [
      "Untitled", "Untitled (2)", "line sep (2)", "xy", "rtltxt", "bad?utf", "Untitled (3)", "fine 👨‍👩‍👧", "line sep",
    ]);
    const projects = await db.all<{ name: string }>("SELECT name FROM projects ORDER BY id");
    // Nothing that reads as an option on the command line
    assert.deepEqual(projects.map((r) => r.name), ["My Project-2", "My Project", "Cafe-Ops", "Project", "1 backlog", "team"]);
    // Only the renamed tickets have a revision with their old title
    const revisions = await db.all<{ title: string }>("SELECT title FROM ticket_revisions ORDER BY id");
    assert.equal(revisions.length, 7);
  });

  it("doesn't cut an emoji in half when shortening a title", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (project_id, title) VALUES (1, '${"a".repeat(499)}😀z');
      PRAGMA user_version = 7;`);
    await migrate(db);
    const [row] = await db.all<{ title: string }>("SELECT title FROM tickets");
    assert.equal(row.title, "a".repeat(499));
  });

  it("turns empty descriptions into null", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (project_id, title, description) VALUES (1, 'A', ''), (1, 'B', 'text'), (1, 'C', ' ' || char(10) || ' '),
        (1, 'D', char(12288) || char(160) || char(8232) || char(65279));
      INSERT INTO ticket_revisions (ticket_id, title, description, benefit, penalty, estimate, risk, tags) VALUES (1, 'A', '  ', 1, 1, 1, 1, '[]'), (2, 'B', 'old', 1, 1, 1, 1, '[]');
      PRAGMA user_version = 8;`);
    await migrate(db);
    const rows = await db.all<{ description: string | null }>("SELECT description FROM tickets ORDER BY id");
    assert.deepEqual(rows.map((r) => r.description), [null, "text", null, null]);
    const revisions = await db.all<{ description: string | null }>("SELECT description FROM ticket_revisions ORDER BY id");
    assert.deepEqual(revisions.map((r) => r.description), [null, "old"]);
  });

  it("refuses a database from a newer schema version", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);

    await assert.rejects(migrate(db), /schema version \d+, but this rewelo supports up to version/);
  });

  it("backfills tag changes with the tag's name at the time of the change", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    // A version 2 table: tag changes without their own prefix/value
    await db.exec(`
      DROP TABLE ticket_tag_changes;
      CREATE TABLE ticket_tag_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL, tag_id INTEGER NOT NULL,
        action TEXT NOT NULL, changed_at TEXT NOT NULL);
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (id, project_id, title) VALUES (1, 1, 'A');
      INSERT INTO tags (id, project_id, prefix, value) VALUES (1, 1, 'state', 'closed');
      INSERT INTO tag_revisions (tag_id, prefix, value, revised_at) VALUES (1, 'state', 'done', '2026-01-02T00:00:00.000Z');
      INSERT INTO ticket_tag_changes (ticket_id, tag_id, action, changed_at) VALUES
        (1, 1, 'added', '2026-01-01T00:00:00.000Z'),
        (1, 1, 'removed', '2026-01-03T00:00:00.000Z');
      ALTER TABLE ticket_deletions DROP COLUMN created_at;
      PRAGMA user_version = 2;`);

    await migrate(db);
    const rows = await db.all<{ value: string }>("SELECT value FROM ticket_tag_changes ORDER BY id");
    assert.deepEqual(rows.map((r) => r.value), ["done", "closed"]);
  });

  it("adds comments to a version 12 database, keeping the event order and its counter", async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name) VALUES (1, 'P');
      INSERT INTO tickets (id, project_id, title) VALUES (1, 1, 'A');
      INSERT INTO tickets (id, project_id, title) VALUES (2, 1, 'B');
      DELETE FROM tickets WHERE id = 2;`);
    // Version 12: no comments, and an event order that knows no comment source
    const triggers = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger'");
    for (const { name } of triggers) await db.exec(`DROP TRIGGER ${name}`);
    await db.exec(`
      DROP TABLE ticket_comments;
      ALTER TABLE event_order RENAME TO event_order_v12;
      CREATE TABLE event_order (
        seq    INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL CHECK (source IN ('ticket', 'revision', 'tag_change', 'deletion')),
        row_id INTEGER NOT NULL,
        UNIQUE (source, row_id)
      );
      INSERT INTO event_order SELECT * FROM event_order_v12;
      UPDATE sqlite_sequence SET seq = 2 WHERE name = 'event_order';
      DROP TABLE event_order_v12;
      PRAGMA user_version = 12;`);

    await migrate(db);
    assert.deepEqual((await db.all("SELECT seq, source, row_id FROM event_order")).map((r) => ({ ...r })), [{ seq: 1, source: "ticket", row_id: 1 }]);
    await db.run("INSERT INTO ticket_comments (ticket_id, body) VALUES (1, 'hi')");
    // Sequence 2 was handed out before (to ticket B): a poller that saw it must see this one
    assert.deepEqual((await db.all("SELECT seq, source FROM event_order WHERE source = 'comment'")).map((r) => ({ ...r })), [{ seq: 3, source: "comment" }]);
    await db.run("INSERT INTO tickets (project_id, title) VALUES (1, 'C')");
    assert.equal((await db.all("SELECT 1 FROM event_order")).length, 3);
    await db.run("DELETE FROM ticket_comments");
    assert.equal((await db.all("SELECT 1 FROM event_order WHERE source = 'comment'")).length, 0);
  });
});
