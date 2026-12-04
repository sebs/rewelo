import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DB } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { createProject, deleteProject } from "../../src/projects/repository.js";
import { createTicket, deleteTicket } from "../../src/tickets/repository.js";
import { addComment, countComments, listComments } from "../../src/comments/repository.js";

describe("ticket comments", () => {
  let db: DB;
  let projectId: number;

  beforeEach(async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    projectId = (await createProject(db, "Acme")).id;
  });

  afterEach(async () => {
    await db.close();
  });

  it("lists a ticket's comments oldest first, with author and time", async () => {
    const t = await createTicket(db, { projectId, title: "Login" });
    const first = await addComment(db, projectId, t.id, { body: "AC 1 passed: see run 41", author: "claude" });
    await addComment(db, projectId, t.id, { body: "Reviewed" });

    const comments = await listComments(db, t.id);
    assert.deepEqual(comments.map((c) => [c.body, c.author]), [["AC 1 passed: see run 41", "claude"], ["Reviewed", null]]);
    assert.match(first.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(comments[0].ticket_id, t.id);
  });

  it("keeps the order comments were written in when they share a millisecond", async () => {
    const t = await createTicket(db, { projectId, title: "Login" });
    for (const body of ["a", "b", "c"]) await addComment(db, projectId, t.id, { body });
    await db.run("UPDATE ticket_comments SET created_at = '2026-01-01T00:00:00.000Z'");
    assert.deepEqual((await listComments(db, t.id)).map((c) => c.body), ["a", "b", "c"]);
  });

  it("pages with limit and offset", async () => {
    const t = await createTicket(db, { projectId, title: "Login" });
    for (const body of ["a", "b", "c", "d"]) await addComment(db, projectId, t.id, { body });
    assert.deepEqual((await listComments(db, t.id, 2, 1)).map((c) => c.body), ["b", "c"]);
    assert.deepEqual((await listComments(db, t.id, undefined, 3)).map((c) => c.body), ["d"]);
    assert.equal(await countComments(db, t.id), 4);
  });

  it("keeps comments to their own ticket", async () => {
    const a = await createTicket(db, { projectId, title: "A" });
    const b = await createTicket(db, { projectId, title: "B" });
    await addComment(db, projectId, a.id, { body: "on A" });
    assert.deepEqual(await listComments(db, b.id), []);
  });

  it("deletes a ticket's comments with the ticket", async () => {
    const t = await createTicket(db, { projectId, title: "Login" });
    await addComment(db, projectId, t.id, { body: "note" });
    await deleteTicket(db, projectId, t.id);
    assert.deepEqual(await db.all("SELECT * FROM ticket_comments"), []);
    assert.deepEqual(await db.all("SELECT * FROM event_order WHERE source = 'comment'"), []);
  });

  it("deletes a project's comments with the project", async () => {
    const t = await createTicket(db, { projectId, title: "Login" });
    await addComment(db, projectId, t.id, { body: "note" });
    await deleteProject(db, "Acme");
    assert.deepEqual(await db.all("SELECT * FROM ticket_comments"), []);
  });

  it("refuses a comment on a ticket that is gone, or of another project", async () => {
    const t = await createTicket(db, { projectId, title: "Login" });
    const other = await createProject(db, "Other");
    await assert.rejects(addComment(db, other.id, t.id, { body: "x" }), /Ticket not found/);
    await deleteTicket(db, projectId, t.id);
    await assert.rejects(addComment(db, projectId, t.id, { body: "x" }), /Ticket not found/);
    assert.deepEqual(await db.all("SELECT * FROM ticket_comments"), []);
  });
});
