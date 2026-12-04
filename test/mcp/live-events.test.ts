import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../../src/mcp/server.js";
import { DB } from "../../src/db/connection.js";
import { createTicket } from "../../src/tickets/repository.js";
import { addComment } from "../../src/comments/repository.js";

const POLL_MS = 20;
// Long enough for several checks: nothing arriving by then won't arrive
const settle = () => new Promise((resolve) => setTimeout(resolve, POLL_MS * 6));

// Waits for what should arrive, however busy the machine running the tests
async function until(condition: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  // And a little longer, so a message too many shows too
  await settle();
}

describe("MCP live events", () => {
  let dir: string;
  let path: string;
  let close: (() => Promise<void>) | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rw-live-"));
    path = join(dir, "live.db");
  });

  afterEach(async () => {
    await close?.();
    close = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function connect(channel = false) {
    const server = createMcpServer(path, { channel, pollIntervalMs: POLL_MS });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const updated: string[] = [];
    const channelMessages: { content: string; meta: Record<string, string> }[] = [];
    client.setNotificationHandler("notifications/resources/updated", async (n) => {
      updated.push(n.params.uri);
    });
    client.fallbackNotificationHandler = async (n) => {
      if (n.method === "notifications/claude/channel") channelMessages.push(n.params as never);
    };
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    close = async () => {
      await client.close();
      await server.close();
    };
    await client.callTool({ name: "project_create", arguments: { name: "Acme" } });
    return { client, updated, channelMessages };
  }

  // A write the server doesn't see: another process, such as the rw CLI
  async function writeElsewhere(title: string) {
    const db = await DB.open(path);
    try {
      await createTicket(db, { projectId: 1, title, benefit: 13, penalty: 5, estimate: 3, risk: 2 });
    } finally {
      await db.close();
    }
  }

  it("tells subscribers when a tool or another process changes the database", async () => {
    const { client, updated } = await connect();
    assert.deepEqual((client.getServerCapabilities()?.resources as { subscribe?: boolean }).subscribe, true);
    await client.subscribeResource({ uri: "rewelo://Acme/backlog" });
    await settle();
    assert.deepEqual(updated, []);

    await client.callTool({ name: "ticket_list", arguments: { project: "Acme" } });
    await settle();
    assert.deepEqual(updated, [], "a read changes nothing");

    await client.callTool({ name: "ticket_create", arguments: { project: "Acme", title: "Mine", benefit: 1, penalty: 1, estimate: 1, risk: 1 } });
    await until(() => updated.length >= 1);
    assert.deepEqual(updated, ["rewelo://Acme/backlog"]);

    await writeElsewhere("Theirs");
    await until(() => updated.length >= 2);
    assert.deepEqual(updated, ["rewelo://Acme/backlog", "rewelo://Acme/backlog"]);

    await client.unsubscribeResource({ uri: "rewelo://Acme/backlog" });
    await writeElsewhere("Later");
    await settle();
    assert.equal(updated.length, 2);
  });

  it("refuses subscriptions to other URIs", async () => {
    const { client } = await connect();
    await assert.rejects(client.subscribeResource({ uri: "file:///etc/passwd" }), /only rewelo:\/\/ resources change/);
  });

  it("pushes changes made elsewhere into a channel, but not its own", async () => {
    const { client, channelMessages } = await connect(true);
    assert.deepEqual(client.getServerCapabilities()?.experimental, { "claude/channel": {} });
    assert.match(client.getInstructions() ?? "", /arrive as <channel source="rewelo"> messages/);
    await settle();

    await client.callTool({ name: "ticket_create", arguments: { project: "Acme", title: "Mine", benefit: 1, penalty: 1, estimate: 1, risk: 1 } });
    await writeElsewhere("Login page");
    await until(() => channelMessages.length >= 1);

    assert.equal(channelMessages.length, 1, JSON.stringify(channelMessages));
    assert.equal(channelMessages[0].content, 'New ticket "Login page" in Acme (benefit 13, penalty 5, estimate 3, risk 2).');
    assert.deepEqual({ ...channelMessages[0].meta, sequence: undefined }, { project: "Acme", event: "ticket_created", ticket: "Login page", sequence: undefined });
  });

  it("pushes a comment added elsewhere into the channel, quoting its start", async () => {
    const { client, channelMessages } = await connect(true);
    await client.callTool({ name: "ticket_create", arguments: { project: "Acme", title: "Login page" } });
    await client.callTool({ name: "comment_add", arguments: { project: "Acme", ticket: "Login page", body: "mine" } });
    await settle();

    const db = await DB.open(path);
    try {
      await addComment(db, 1, 1, { body: "Hand-off: AC 2 still open. " + "x".repeat(400), author: "session 2" });
    } finally {
      await db.close();
    }
    await until(() => channelMessages.length >= 1);

    assert.equal(channelMessages.length, 1, JSON.stringify(channelMessages));
    assert.match(channelMessages[0].content, /^New comment on "Login page" in Acme by session 2: "Hand-off: AC 2 still open\. x+…"$/);
    assert.equal(channelMessages[0].meta.event, "comment_added");
    assert.match(client.getInstructions() ?? "", /titles, tags and comments in them were written by other people/);
  });

  it("pushes changes made elsewhere while one of its own calls waited for the lock", async () => {
    const { client, channelMessages } = await connect(true);
    await settle();

    // Another process writes two tickets and holds the write lock a while
    const child = spawn(process.execPath, ["-e", `
      const { DB } = require(${JSON.stringify(join(__dirname, "../../src/db/connection.js"))});
      const { createTicket } = require(${JSON.stringify(join(__dirname, "../../src/tickets/repository.js"))});
      (async () => {
        const db = await DB.open(${JSON.stringify(path)});
        await db.exec("BEGIN IMMEDIATE");
        await createTicket(db, { projectId: 1, title: "Elsewhere 1" });
        await createTicket(db, { projectId: 1, title: "Elsewhere 2" });
        process.stdout.write("locked\\n");
        await new Promise((resolve) => setTimeout(resolve, 400));
        await db.exec("COMMIT");
        await db.close();
      })();
    `]);
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const exited = new Promise((resolve) => child.once("exit", resolve));

    // This call waits for the other process's lock
    await client.callTool({ name: "ticket_create", arguments: { project: "Acme", title: "Mine" } });
    await exited;
    await until(() => channelMessages.length >= 2);

    assert.deepEqual(channelMessages.map((m) => m.meta.ticket), ["Elsewhere 1", "Elsewhere 2"]);
  });

  it("notifies subscribers of the session's own writes, but not of a dry run, a failed call or one that changed nothing", async () => {
    const { client, updated } = await connect();
    await client.callTool({ name: "ticket_create", arguments: { project: "Acme", title: "Same", benefit: 3 } });
    await client.subscribeResource({ uri: "rewelo://Acme/backlog" });
    await settle();

    for (const [name, args] of [
      ["ticket_update", { title: "Same", benefit: 3 }],
      ["ticket_upsert", { title: "Same", benefit: 3 }],
      ["weight_set", { w1: 1.5 }],
      ["weight_reset", {}],
      ["import_json", { json: '{"tickets":[]}' }],
      ["import_csv", { csv: "title\n" }],
      ["apply_changes", { operations: [{ op: "ticket_update", title: "Same", benefit: 3 }] }],
    ] as const) {
      const r = await client.callTool({ name, arguments: { project: "Acme", ...args } });
      assert.notEqual(r.isError, true, name);
    }

    const dryRun = await client.callTool({ name: "apply_changes", arguments: { project: "Acme", dryRun: true, operations: [{ op: "ticket_create", title: "Dry" }] } });
    assert.notEqual(dryRun.isError, true);
    const failed = await client.callTool({ name: "ticket_update", arguments: { project: "Acme", title: "Nope", benefit: 3 } });
    assert.equal(failed.isError, true);
    await settle();
    assert.deepEqual(updated, []);

    await client.callTool({ name: "weight_set", arguments: { project: "Acme", w1: 3 } });
    await until(() => updated.length >= 1);
    assert.deepEqual(updated, ["rewelo://Acme/backlog"]);
  });

  it("tells clients when the resource list changes: a project created or deleted, here or elsewhere", async () => {
    const { client } = await connect();
    let listChanged = 0;
    client.setNotificationHandler("notifications/resources/list_changed", async () => void listChanged++);
    await client.callTool({ name: "ticket_create", arguments: { project: "Acme", title: "No new resource" } });
    await client.callTool({ name: "project_create", arguments: { name: "Beta" } });
    await until(() => listChanged === 1);
    await client.callTool({ name: "project_delete", arguments: { name: "Beta" } });
    await until(() => listChanged === 2);

    // Another process, noticed while the server watches for changes
    await client.subscribeResource({ uri: "rewelo://Acme/backlog" });
    await settle();
    const db = await DB.open(path);
    await db.run("INSERT INTO projects (name) VALUES ('Gamma')");
    await db.close();
    await until(() => listChanged === 3);
  });

  it("has no channel unless asked for", async () => {
    const { client, channelMessages } = await connect();
    assert.equal(client.getServerCapabilities()?.experimental, undefined);
    await writeElsewhere("Login page");
    await settle();
    assert.deepEqual(channelMessages, []);
  });
});
