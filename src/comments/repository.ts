import { DB } from "../db/connection.js";
import { AppError } from "../errors.js";

// Comments on a ticket: remarks added over time (evidence, review findings,
// decisions, hand-off notes) that belong to the ticket without being part of
// its definition. Append-only: a correction is a new comment. Deleted with
// their ticket.

export interface Comment {
  id: number;
  ticket_id: number;
  body: string;
  /** Free text, such as a name or "claude"; null when none was given */
  author: string | null;
  created_at: string;
}

/**
 * Add a comment to a ticket of the project. Body and author are expected
 * validated (validateCommentBody, validateCommentAuthor).
 */
export async function addComment(
  db: DB,
  projectId: number,
  ticketId: number,
  input: { body: string; author?: string }
): Promise<Comment> {
  // The check and the write in one transaction: another process may have
  // deleted the ticket since the caller looked it up, and a comment must not
  // outlive its ticket
  return db.transaction(async () => {
    if ((await db.all(`SELECT 1 FROM tickets WHERE id = ? AND project_id = ?`, ticketId, projectId)).length === 0) {
      throw new AppError("Ticket not found (it may just have been deleted)");
    }
    const [comment] = await db.all<Comment>(
      `INSERT INTO ticket_comments (ticket_id, body, author) VALUES (?, ?, ?) RETURNING *`,
      ticketId,
      input.body,
      input.author ?? null
    );
    return comment;
  });
}

/** Oldest first; limit and offset page through a long list */
export async function listComments(db: DB, ticketId: number, limit?: number, offset?: number): Promise<Comment[]> {
  // LIMIT -1 is SQLite's "no limit", needed for an OFFSET on its own
  return db.all<Comment>(
    `SELECT * FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at, id LIMIT ? OFFSET ?`,
    ticketId,
    limit ?? -1,
    offset ?? 0
  );
}

export async function countComments(db: DB, ticketId: number): Promise<number> {
  const [{ n }] = await db.all<{ n: number }>(`SELECT count(*) AS n FROM ticket_comments WHERE ticket_id = ?`, ticketId);
  return n;
}
