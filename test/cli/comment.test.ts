import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./run.js";

describe("rw comment (CLI)", () => {
  let dir: string;
  const rw = (...args: string[]) => runCli(["--db", join(dir, "c.db"), ...args]);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rw-comment-"));
    rw("project", "create", "P");
    rw("ticket", "create", "--project", "P", "--title", "Login");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("adds comments and lists them oldest first, with author and time", () => {
    const added = rw("comment", "add", "--project", "P", "--ticket", "Login", "--body", "AC 1 passed", "--author", "claude");
    assert.equal(added.code, 0, added.stderr);
    assert.equal(added.stdout.trim(), 'Added a comment to "Login"');
    rw("comment", "add", "--project", "P", "--ticket", "Login", "--body", "Line one\nline two");

    const listed = JSON.parse(rw("--json", "comment", "list", "--project", "P", "--ticket", "Login").stdout);
    assert.deepEqual(listed.map((c: { author: string | null; body: string }) => [c.author, c.body]), [["claude", "AC 1 passed"], [null, "Line one\nline two"]]);
    assert.match(listed[0].created_at, /^\d{4}-\d\d-\d\dT/);

    const table = rw("comment", "list", "--project", "P", "--ticket", "Login").stdout;
    assert.match(table, /^#\s+\|\s+Author\s+\|\s+Created At\s+\|\s+Comment$/m);
    // A line break in a comment doesn't break the table's row
    assert.match(table, /Line one\\nline two$/m);
    assert.deepEqual(rw("--quiet", "comment", "list", "--project", "P", "--ticket", "Login").stdout.split("\n").filter(Boolean), ["AC 1 passed", "Line one\\nline two"]);
    const page = rw("--csv", "comment", "list", "--project", "P", "--ticket", "Login", "--offset", "1").stdout.trimEnd();
    assert.match(page, /^#,Author,Created At,Comment\n2,,[^,]+,"Line one\nline two"$/);
  });

  it("says when a ticket has no comments, or none on the page", () => {
    assert.equal(rw("comment", "list", "--project", "P", "--ticket", "Login").stdout.trim(), "No comments found.");
    rw("comment", "add", "--project", "P", "--ticket", "Login", "--body", "x");
    assert.equal(rw("comment", "list", "--project", "P", "--ticket", "Login", "--offset", "1").stdout.trim(), "No comments after the first 1.");
  });

  it("refuses a body over the limit (naming it), a blank body and an unknown ticket", () => {
    const long = rw("comment", "add", "--project", "P", "--ticket", "Login", "--body", "a".repeat(10_001));
    assert.equal(long.code, 1);
    assert.match(long.stderr, /Comment body must not exceed 10000 characters/);
    const blank = rw("comment", "add", "--project", "P", "--ticket", "Login", "--body", "  ");
    assert.match(blank.stderr, /Comment body must not be empty/);
    const unknown = rw("comment", "add", "--project", "P", "--ticket", "Nope", "--body", "x");
    assert.match(unknown.stderr, /Ticket "Nope" not found/);
  });

  it("makes comment list an error once the ticket is deleted", () => {
    rw("comment", "add", "--project", "P", "--ticket", "Login", "--body", "x");
    rw("ticket", "delete", "--project", "P", "--title", "Login");
    const r = rw("comment", "list", "--project", "P", "--ticket", "Login");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Ticket "Login" not found/);
  });

  it("shows comments in the event log and project diff, and keeps them through export and import", () => {
    rw("comment", "add", "--project", "P", "--ticket", "Login", "--body", "Decided: no SSO", "--author", "ada");
    assert.match(rw("report", "event-log", "--project", "P").stdout, /comment_added\s+Login\s+.*Decided: no SSO/);
    assert.match(rw("project", "diff", "--project", "P", "--since", "2000-01-01").stdout, /New comments \(1\):\n {2}Login \(ada\): Decided: no SSO/);

    const file = join(dir, "p.json");
    rw("export", "json", "--project", "P", "--output", file);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")).tickets[0].comments.map((c: { body: string }) => c.body), ["Decided: no SSO"]);
    const imported = rw("import", "json", file, "--project", "Q");
    assert.equal(imported.code, 0, imported.stderr);
    const copy = JSON.parse(rw("--json", "comment", "list", "--project", "Q", "--ticket", "Login").stdout);
    assert.deepEqual(copy.map((c: { author: string; body: string }) => [c.author, c.body]), [["ada", "Decided: no SSO"]]);
  });
});
