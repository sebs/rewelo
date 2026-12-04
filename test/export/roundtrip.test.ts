import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DB } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { createProject } from "../../src/projects/repository.js";
import { createTicket, deleteTicket, listTickets, updateTicket } from "../../src/tickets/repository.js";
import { getProjectDiff } from "../../src/reports/diff.js";
import { getProjectTimes } from "../../src/reports/times.js";
import { listRevisions } from "../../src/revisions/repository.js";
import { getTagChangeLog } from "../../src/tags/audit.js";
import { createTag, deleteTag, listTags, renameTag } from "../../src/tags/repository.js";
import { assignTag, getTicketTags, removeTag } from "../../src/tags/assignment.js";
import { exportCsv } from "../../src/transfer/csv/export.js";
import { exportJson } from "./helpers.js";
import { importCsv } from "../../src/transfer/csv/import.js";
import { importJson } from "../../src/transfer/json/import.js";
import { getEventLog } from "../../src/reports/event-log.js";
import { addComment, listComments } from "../../src/comments/repository.js";
import { createRelation, listProjectRelations } from "../../src/relations/repository.js";
import { getWeights, setWeights } from "../../src/weights/repository.js";

describe("round-trip", () => {
  let db: DB;
  // A ticket's times, as its project's times report computes them
  const timesOf = async (t: { id: number; project_id: number }) =>
    (await getProjectTimes(db, t.project_id)).find((x) => x.ticketId === t.id)!;
  let projectId: number;

  beforeEach(async () => {
    db = await DB.open(":memory:");
    await migrate(db);
    const project = await createProject(db, "RoundTrip");
    projectId = project.id;
  });

  afterEach(async () => {
    await db.close();
  });

  it("CSV round-trip preserves ticket data", async () => {
    const t = await createTicket(db, { projectId, title: "Login", benefit: 8, penalty: 3, estimate: 5, risk: 2 });
    const tag = await createTag(db, projectId, "state", "backlog");
    await assignTag(db, t.id, tag.id);

    const csv = await exportCsv(db, projectId);

    // Import into a new project
    const project2 = await createProject(db, "Target");
    await importCsv(db, project2.id, csv);

    const imported = await listTickets(db, project2.id);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].title, "Login");
    assert.equal(imported[0].benefit, 8);
    assert.equal(imported[0].penalty, 3);
    assert.equal(imported[0].estimate, 5);
    assert.equal(imported[0].risk, 2);

    const importedTags = await getTicketTags(db, imported[0].id);
    assert.equal(importedTags.length, 1);
    assert.equal(importedTags[0].prefix, "state");
    assert.equal(importedTags[0].value, "backlog");
  });

  it("JSON round-trip preserves ticket data", async () => {
    const t = await createTicket(db, { projectId, title: "Signup", benefit: 5, penalty: 2, estimate: 3, risk: 1 });
    const tag = await createTag(db, projectId, "feature", "auth");
    await assignTag(db, t.id, tag.id);

    const data = await exportJson(db, projectId);
    const json = JSON.stringify(data);

    const project2 = await createProject(db, "Target2");
    await importJson(db, project2.id, json);

    const imported = await listTickets(db, project2.id);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].title, "Signup");
    assert.equal(imported[0].benefit, 5);

    const importedTags = await getTicketTags(db, imported[0].id);
    assert.equal(importedTags.length, 1);
    assert.equal(importedTags[0].prefix, "feature");
    assert.equal(importedTags[0].value, "auth");
  });

  it("JSON round-trip preserves relations and weights", async () => {
    const a = await createTicket(db, { projectId, title: "A" });
    const b = await createTicket(db, { projectId, title: "B" });
    await createRelation(db, projectId, a.id, b.id, "blocks");
    await createRelation(db, projectId, a.id, b.id, "relates-to");
    await setWeights(db, projectId, { w1: 3, w2: 1, w3: 2, w4: 0.5 });

    const json = JSON.stringify(await exportJson(db, projectId));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);
    await importJson(db, target.id, JSON.stringify({ tickets: [], relations: JSON.parse(json).relations }));

    const relations = (await listProjectRelations(db, target.id)).map((r) => [r.source_title, r.relation_type, r.target_title]);
    assert.deepEqual(relations, [["A", "blocks", "B"], ["A", "relates-to", "B"]]);
    const { w1, w2, w3, w4 } = await getWeights(db, target.id);
    assert.deepEqual([w1, w2, w3, w4], [3, 1, 2, 0.5]);
  });

  it("JSON import rejects relations to unknown tickets and invalid weights", async () => {
    await assert.rejects(
      importJson(db, projectId, JSON.stringify({ tickets: [], relations: [{ source: "X", type: "blocks", target: "Y" }] })),
      /Relation 1: ticket "X" not found/
    );
    await assert.rejects(
      importJson(db, projectId, JSON.stringify({ tickets: [], weights: { w1: 1, w2: 1, w3: 0, w4: 0 } })),
      /Weights: /
    );
  });

  it("JSON round-trip with history restores creation time, revisions and tag changes", async () => {
    const t = await createTicket(db, { projectId, title: "Hist", benefit: 3 });
    await updateTicket(db, projectId, t.id, { benefit: 8 });
    await assignTag(db, t.id, (await createTag(db, projectId, "state", "wip")).id);
    await assignTag(db, t.id, (await createTag(db, projectId, "state", "done")).id);
    await db.run("UPDATE tickets SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", t.id);
    await db.run("UPDATE ticket_tag_changes SET changed_at = '2026-01-03T00:00:00.000Z' WHERE ticket_id = ? AND value = 'wip'", t.id);
    await db.run("UPDATE ticket_tag_changes SET changed_at = '2026-01-11T00:00:00.000Z' WHERE ticket_id = ? AND value = 'done'", t.id);

    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);

    const [copy] = await listTickets(db, target.id);
    assert.equal(copy.created_at, "2026-01-01T00:00:00.000Z");
    const times = await timesOf(copy);
    assert.deepEqual([times.leadTimeDays, times.cycleTimeDays], [10, 8]);
    assert.deepEqual((await listRevisions(db, copy.id)).map((r) => r.benefit), [3]);
    assert.deepEqual(
      (await getTagChangeLog(db, copy.id)).map((c) => `${c.action} ${c.value}`),
      (await getTagChangeLog(db, t.id)).map((c) => `${c.action} ${c.value}`)
    );
  });

  it("JSON round-trip with history keeps deleted tickets: in the event log and project diff", async () => {
    const keep = await createTicket(db, { projectId, title: "Keep" });
    const gone = await createTicket(db, { projectId, title: "Gone" });
    await deleteTicket(db, projectId, gone.id);
    await db.run("UPDATE tickets SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", keep.id);
    await db.run("UPDATE ticket_deletions SET created_at = '2026-01-02T00:00:00.000Z', deleted_at = '2026-01-05T00:00:00.000Z'");

    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);

    const deleted = (await getEventLog(db, target.id)).filter((e) => e.type === "ticket_deleted");
    assert.deepEqual(deleted.map((e) => [e.ticketTitle, e.timestamp]), [["Gone", "2026-01-05T00:00:00.000Z"]]);
    // Not the id of a ticket that exists
    assert.equal((await listTickets(db, target.id)).some((t) => t.id === deleted[0].ticketId), false);
    assert.deepEqual((await getProjectDiff(db, target.id, "2026-01-03")).deletedTickets.map((t) => t.title), ["Gone"]);
    assert.deepEqual((await getProjectDiff(db, target.id, "2026-01-01")).deletedTickets, []);
  });

  it("JSON restore into the project it came from records each deletion once", async () => {
    const keep = await createTicket(db, { projectId, title: "Keep" });
    const gone = await createTicket(db, { projectId, title: "Gone" });
    await deleteTicket(db, projectId, gone.id);
    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    await deleteTicket(db, projectId, keep.id);

    await importJson(db, projectId, json);
    await deleteTicket(db, projectId, (await listTickets(db, projectId))[0].id);
    await importJson(db, projectId, json);
    const deleted = (await getEventLog(db, projectId)).filter((e) => e.type === "ticket_deleted").map((e) => e.ticketTitle);
    // Gone once, Keep for each time it was deleted here
    assert.deepEqual(deleted.sort(), ["Gone", "Keep", "Keep"]);
  });

  it("JSON restore leaves out, and reports, relations older versions stored but the others contradict", async () => {
    const [a, b, c] = [await createTicket(db, { projectId, title: "A" }), await createTicket(db, { projectId, title: "B" }), await createTicket(db, { projectId, title: "C" })];
    await createRelation(db, projectId, a.id, b.id, "blocks");
    await createRelation(db, projectId, b.id, c.id, "precedes");
    // As older versions stored them: a cycle, and a pair in the opposite order
    await db.run(`INSERT INTO ticket_relations (project_id, source_id, target_id, relation_type) VALUES (?, ?, ?, 'precedes'), (?, ?, ?, 'follows')`, projectId, c.id, a.id, projectId, a.id, c.id);
    await db.run(`INSERT INTO ticket_relations (project_id, source_id, target_id, relation_type) VALUES (?, ?, ?, 'depends-on'), (?, ?, ?, 'is-depended-on-by')`, projectId, a.id, b.id, projectId, b.id, a.id);
    const json = JSON.stringify(await exportJson(db, projectId));
    const target = await createProject(db, "Restored");
    const result = await importJson(db, target.id, json);
    assert.equal(result.imported, 3);
    assert.equal(result.relationsCreated, 2);
    assert.deepEqual(result.relationsSkipped?.map((r) => [r.source, r.type, r.target]), [["C", "precedes", "A"], ["A", "depends-on", "B"]]);
    assert.match(result.relationsSkipped![0].reason, /would close a cycle/);
    assert.match(result.relationsSkipped![1].reason, /contradicts an existing relation/);
    // Other relation errors still fail the import
    await assert.rejects(importJson(db, (await createProject(db, "Self")).id, JSON.stringify({ tickets: [{ title: "X" }], relations: [{ source: "X", type: "blocks", target: "X" }] })), /Relation 1: A ticket cannot relate to itself/);
  });

  it("JSON import rejects malformed history", async () => {
    await assert.rejects(
      importJson(db, projectId, JSON.stringify({ tickets: [{ title: "X", createdAt: "yesterday" }] })),
      /Ticket 1: createdAt must be an ISO timestamp/
    );
    await assert.rejects(
      importJson(db, projectId, JSON.stringify({ tickets: [{ title: "X", tagChanges: [{ action: "moved", prefix: "a", value: "b", changed_at: "2026-01-01" }] }] })),
      /Ticket 1: tag change 1: action must be/
    );
  });

  it("JSON round-trip with history keeps lead times and tags when a tag was renamed", async () => {
    const t = await createTicket(db, { projectId, title: "Renamed" });
    await assignTag(db, t.id, (await createTag(db, projectId, "state", "wip")).id);
    const complete = await createTag(db, projectId, "state", "complete");
    await assignTag(db, t.id, complete.id);
    await renameTag(db, projectId, complete.id, "state", "done");

    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);

    const [copy] = await listTickets(db, target.id);
    const times = await timesOf(copy);
    assert.equal(times.leadTimeDays, 0);
    assert.equal(times.cycleTimeDays, 0);
    assert.deepEqual((await listTags(db, target.id)).map((tag) => tag.value), ["done", "wip"]);
    assert.deepEqual((await getTagChangeLog(db, copy.id)).map((c) => `${c.action} ${c.value}`), ["added wip", "removed wip", "added complete"]);
  });

  it("JSON import skips symmetric relations that already exist, in either order", async () => {
    const b = await createTicket(db, { projectId, title: "B" });
    const a = await createTicket(db, { projectId, title: "A" });
    await createRelation(db, projectId, a.id, b.id, "relates-to");

    const relations = [
      { source: "A", type: "relates-to", target: "B" },
      { source: "B", type: "relates-to", target: "A" },
    ];
    await importJson(db, projectId, JSON.stringify({ tickets: [], relations }));
    assert.equal((await listProjectRelations(db, projectId)).length, 1);
  });

  it("JSON import names the relation it cannot create", async () => {
    const tickets = [{ title: "A" }, { title: "B" }];
    const relations = [
      { source: "A", type: "blocks", target: "B" },
      { source: "B", type: "blocks", target: "A" },
    ];
    // One the others contradict is left out and reported, not an error
    const { relationsCreated, relationsSkipped } = await importJson(db, projectId, JSON.stringify({ tickets, relations }));
    assert.equal(relationsCreated, 1);
    assert.match(relationsSkipped![0].reason, /^The reverse relation already exists: "A" blocks "B"$/);
    await assert.rejects(
      importJson(db, (await createProject(db, "Self relation")).id, JSON.stringify({ tickets, relations: [{ source: "A", type: "blocks", target: "A" }] })),
      /Relation 1: A ticket cannot relate to itself/
    );
  });

  it("JSON import rejects history that could not have happened", async () => {
    const ticket = (extra: Record<string, unknown>) =>
      JSON.stringify({ tickets: [{ title: "F", tags: [{ prefix: "state", value: "done" }], ...extra }] });
    const done = (changed_at: string) => ({ action: "added", prefix: "state", value: "done", changed_at });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ createdAt: "2026-06-01T00:00:00Z", tagChanges: [done("2026-01-01T00:00:00Z")] }, /tag change 1 changed_at is before createdAt/],
      [{ createdAt: "2999-01-01T00:00:00Z" }, /createdAt is in the future/],
      [{ tagChanges: [done("2026-02-01T00:00:00Z"), { ...done("2026-01-01T00:00:00Z"), action: "removed" }] }, /tag change 2 is earlier/],
      [{ tagChanges: [{ action: "added", prefix: "state", value: "x", changed_at: "2026-01-01T00:00:00Z" }] }, /do not end in the ticket's tags/],
      [{ tagChanges: [{ ...done("2026-01-01T00:00:00Z"), action: "removed" }] }, /state:done is removed but was not there/],
    ];
    for (const [extra, message] of cases) {
      await assert.rejects(importJson(db, projectId, ticket(extra)), message, JSON.stringify(extra));
    }
    assert.equal((await listTickets(db, projectId)).length, 0);
  });

  it("JSON import reports a string score in a revision as not a number", async () => {
    const revisions = [{ title: "R", benefit: "5", penalty: 1, estimate: 1, risk: 1, tags: [], revised_at: "2026-01-01T00:00:00Z" }];
    await assert.rejects(
      importJson(db, projectId, JSON.stringify({ tickets: [{ title: "R", revisions }] })),
      /Ticket 1: revision 1 benefit must be a number, got "5"/
    );
  });

  it("JSON round-trip with history keeps the order of same-millisecond events", async () => {
    const [a, b, c] = [await createTicket(db, { projectId, title: "A" }), await createTicket(db, { projectId, title: "B" }), await createTicket(db, { projectId, title: "C" })];
    const wip = await createTag(db, projectId, "state", "wip");
    const done = await createTag(db, projectId, "state", "done");
    await updateTicket(db, projectId, c.id, { benefit: 5 });
    for (const t of [a, b, c]) await assignTag(db, t.id, wip.id);
    for (const t of [c, a]) await assignTag(db, t.id, done.id);
    await db.run("UPDATE ticket_tag_changes SET changed_at = '2026-01-02T00:00:00.000Z'");
    await db.run("UPDATE ticket_revisions SET revised_at = '2026-01-02T00:00:00.000Z'");
    await db.run("UPDATE tickets SET created_at = '2026-01-01T00:00:00.000Z'");

    const events = async (id: number) =>
      (await getEventLog(db, id)).map((e) => `${e.type} ${e.ticketTitle} ${(e.detail as any).value ?? ""}`);
    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);

    assert.deepEqual(await events(target.id), await events(projectId));
  });

  it("JSON import restores revision titles that today's title rules reject", async () => {
    const revisions = [
      { title: "Fix\u200Bbug", benefit: 1, penalty: 1, estimate: 1, risk: 1, tags: [], revised_at: "2026-01-01T00:00:00Z" },
    ];
    await importJson(db, projectId, JSON.stringify({ tickets: [{ title: "Fix bug", revisions }] }));
    const [t] = await listTickets(db, projectId);
    assert.equal((await listRevisions(db, t.id))[0].title, "Fix\u200Bbug");
    await assert.rejects(
      importJson(db, projectId, JSON.stringify({ tickets: [{ title: "Other", revisions: [{ ...revisions[0], title: "" }] }] })),
      /Ticket 1: revision 1: title must be a non-empty string/
    );
  });

  it("JSON history round trip doesn't bring back a deleted tag", async () => {
    const t = await createTicket(db, { projectId, title: "A" });
    const wip = await createTag(db, projectId, "state", "wip");
    await assignTag(db, t.id, wip.id);
    await removeTag(db, t.id, wip.id);
    await deleteTag(db, projectId, wip.id);

    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);
    assert.deepEqual(await listTags(db, target.id), []);
    const [copy] = await listTickets(db, target.id);
    assert.deepEqual((await getTagChangeLog(db, copy.id)).map((c) => `${c.action} ${c.prefix}:${c.value}`), ["added state:wip", "removed state:wip"]);
  });

  it("JSON history round trip restores a tag renamed and then deleted", async () => {
    const t = await createTicket(db, { projectId, title: "A" });
    const wip = await createTag(db, projectId, "state", "wip");
    await assignTag(db, t.id, wip.id);
    await renameTag(db, projectId, wip.id, "state", "doing");
    await removeTag(db, t.id, wip.id);
    await deleteTag(db, projectId, wip.id);
    // A tag of the old name again, which is a different tag
    await assignTag(db, t.id, (await createTag(db, projectId, "state", "wip")).id);

    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);
    assert.deepEqual((await listTags(db, target.id)).map((tag) => `${tag.prefix}:${tag.value}`), ["state:wip"]);
    const [copy] = await listTickets(db, target.id);
    assert.deepEqual((await getTagChangeLog(db, copy.id)).map((c) => `${c.action} ${c.prefix}:${c.value}`), [
      "added state:wip",
      "removed state:doing",
      "added state:wip",
    ]);
  });

  it("a restored backup whose tags have no recorded changes can be backed up and restored again", async () => {
    const old = { tickets: [{ title: "A", tags: [{ prefix: "state", value: "done" }], createdAt: "2025-01-01T00:00:00.000Z" }] };
    await importJson(db, projectId, JSON.stringify(old));
    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);
    const [copy] = await listTickets(db, target.id);
    assert.deepEqual((await getTicketTags(db, copy.id)).map((t) => `${t.prefix}:${t.value}`), ["state:done"]);

    // Changes that do mention a tag still have to add up
    const bad = { tickets: [{ title: "B", tags: [{ prefix: "state", value: "done" }], createdAt: "2025-01-01T00:00:00.000Z",
      tagChanges: [{ action: "added", prefix: "state", value: "done", changed_at: "2025-01-02T00:00:00.000Z" },
        { action: "removed", prefix: "state", value: "done", changed_at: "2025-01-03T00:00:00.000Z" }] }] };
    await assert.rejects(importJson(db, target.id, JSON.stringify(bad)), /tagChanges do not end in the ticket's tags/);
  });

  it("JSON history round trip keeps when each ticket was last updated", async () => {
    await importJson(db, projectId, JSON.stringify({ tickets: [{ title: "A", createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-02-01T00:00:00.000Z" }, { title: "B", createdAt: "2025-01-01T00:00:00.000Z" }] }));
    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);
    const copies = await listTickets(db, target.id);
    assert.deepEqual(copies.map((t) => [t.title, t.updated_at]), [
      ["A", "2025-02-01T00:00:00.000Z"],
      ["B", "2025-01-01T00:00:00.000Z"],
    ]);
    await assert.rejects(
      importJson(db, target.id, JSON.stringify({ tickets: [{ title: "C", createdAt: "2025-01-02T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z" }] })),
      /updatedAt is before createdAt/
    );
  });

  it("JSON import stores a blank revision description as null", async () => {
    const revisions = [
      { title: "T", description: "   ", benefit: 1, penalty: 1, estimate: 1, risk: 1, tags: [], revised_at: "2026-01-01T00:00:00Z" },
    ];
    await importJson(db, projectId, JSON.stringify({ tickets: [{ title: "T", revisions }] }));
    const [t] = await listTickets(db, projectId);
    assert.equal((await listRevisions(db, t.id))[0].description, null);
  });

  it("JSON import tolerates history a few seconds ahead of this machine's clock", async () => {
    const soon = new Date(Date.now() + 3000).toISOString();
    const tagChanges = [{ action: "added", prefix: "state", value: "done", changed_at: soon }];
    await importJson(db, projectId, JSON.stringify({ tickets: [{ title: "Fresh", tags: [{ prefix: "state", value: "done" }], tagChanges }] }));
    assert.equal((await listTickets(db, projectId)).length, 1);
  });

  it("dates a ticket imported without createdAt by its first recorded change", async () => {
    const tagChanges = [
      { action: "added", prefix: "state", value: "wip", changed_at: "2024-01-01T00:00:00Z" },
      { action: "removed", prefix: "state", value: "wip", changed_at: "2024-01-10T00:00:00Z" },
      { action: "added", prefix: "state", value: "done", changed_at: "2024-01-10T00:00:00Z" },
    ];
    await importJson(db, projectId, JSON.stringify({ tickets: [{ title: "Old", tags: [{ prefix: "state", value: "done" }], tagChanges }] }));
    const [t] = await listTickets(db, projectId);
    assert.equal(t.created_at, "2024-01-01T00:00:00.000Z");
    assert.equal((await timesOf(t)).leadTimeDays, 9);
  });

  it("rejects imported history in year 10000", async () => {
    await assert.rejects(
      importJson(db, projectId, JSON.stringify({ tickets: [{ title: "Far", createdAt: "9999-12-31T23:00:00-05:00" }] })),
      /Ticket 1: createdAt must be an ISO timestamp/
    );
  });

  it("doesn't date an imported ticket's tags to the import when only createdAt is known", async () => {
    await importJson(db, projectId, JSON.stringify({ tickets: [{ title: "Old", tags: [{ prefix: "state", value: "done" }], createdAt: "2020-01-01T00:00:00Z" }] }));
    const [t] = await listTickets(db, projectId);
    assert.equal((await timesOf(t)).leadTimeDays, undefined);
    assert.deepEqual((await getTicketTags(db, t.id)).map((tag) => tag.value), ["done"]);
  });

  it("JSON round-trip restores every comment with its author and time, into an empty database", async () => {
    const t = await createTicket(db, { projectId, title: "Login" });
    await createTicket(db, { projectId, title: "Quiet" });
    await addComment(db, projectId, t.id, { body: "AC 1 passed\nsee run 41", author: "claude" });
    await addComment(db, projectId, t.id, { body: "Reviewed" });
    await db.run("UPDATE tickets SET created_at = '2026-01-01T00:00:00.000Z'");
    await db.run("UPDATE ticket_comments SET created_at = '2026-01-02T00:00:00.000Z' WHERE body = 'Reviewed'");

    for (const withHistory of [false, true]) {
      const data = await exportJson(db, projectId, { withHistory });
      // Only tickets with comments have the key
      assert.equal("comments" in data.tickets.find((x) => x.title === "Quiet")!, false);
      const empty = await DB.open(":memory:");
      try {
        await migrate(empty);
        const target = await createProject(empty, "Target");
        await importJson(empty, target.id, JSON.stringify(data));
        const [copy] = (await listTickets(empty, target.id)).filter((x) => x.title === "Login");
        const strip = (c: { author: string | null; body: string; created_at: string }) => [c.author, c.body, c.created_at];
        assert.deepEqual((await listComments(empty, copy.id)).map(strip), (await listComments(db, t.id)).map(strip), `withHistory ${withHistory}`);
      } finally {
        await empty.close();
      }
    }
  });

  it("JSON round-trip with history keeps the order of comments among same-millisecond events", async () => {
    const t = await createTicket(db, { projectId, title: "A" });
    await addComment(db, projectId, t.id, { body: "first" });
    await assignTag(db, t.id, (await createTag(db, projectId, "state", "wip")).id);
    await addComment(db, projectId, t.id, { body: "second" });
    const at = "2026-01-01T00:00:00.000Z";
    await db.run("UPDATE tickets SET created_at = ?, updated_at = ?", at, at);
    await db.run("UPDATE ticket_comments SET created_at = ?", at);
    await db.run("UPDATE ticket_tag_changes SET changed_at = ?", at);

    const json = JSON.stringify(await exportJson(db, projectId, { withHistory: true }));
    const target = await createProject(db, "Target");
    await importJson(db, target.id, json);
    const order = async (pid: number) => (await getEventLog(db, pid, undefined, undefined, 0)).map((e) => `${e.type} ${e.detail.body ?? e.detail.value ?? ""}`);
    assert.deepEqual(await order(target.id), await order(projectId));
  });

  it("JSON import refuses comments that are malformed, too long or could not have happened", async () => {
    const target = await createProject(db, "Target");
    const ticket = (comments: unknown, extra: object = {}) => JSON.stringify({ tickets: [{ title: "T", comments, ...extra }] });
    const ok = { author: null, body: "x", created_at: "2026-01-01T00:00:00.000Z" };
    await assert.rejects(importJson(db, target.id, ticket([{ ...ok, body: "a\u0000b" }])), /Ticket 1: comment 1: Comment body must not contain null bytes/);
    await assert.rejects(importJson(db, target.id, ticket([{ ...ok, body: "a".repeat(10_001) }])), /comment 1: Comment body must not exceed 10000 characters/);
    await assert.rejects(importJson(db, target.id, ticket([{ ...ok, body: "   " }])), /must not be empty/);
    await assert.rejects(importJson(db, target.id, ticket([{ ...ok, likes: 3 }])), /likes/);
    await assert.rejects(importJson(db, target.id, ticket([{ ...ok, author: 7 }])), /author must be a string or null/);
    await assert.rejects(importJson(db, target.id, ticket([{ ...ok, created_at: "3000-01-01T00:00:00Z" }])), /in the future/);
    await assert.rejects(importJson(db, target.id, ticket([ok], { createdAt: "2026-02-01T00:00:00Z" })), /before createdAt/);
    await assert.rejects(importJson(db, target.id, ticket({})), /comments must be an array/);
    assert.deepEqual(await listTickets(db, target.id), []);
  });
});
