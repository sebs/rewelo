import { Command } from "commander";
import { addComment, listComments } from "../../comments/repository.js";
import { requireTicket } from "../../app/tickets.js";
import { validateCommentAuthor, validateCommentBody } from "../../validation/strings.js";
import { withProject, type GlobalOptions } from "../context.js";
import { PROJECT_OPTION, parseNonNegativeIntOption, type ProjectOptions } from "../options.js";
import { emptyPage, escapeControls, printResult, printRows } from "../output.js";

export function registerCommentCommands(program: Command): void {
  const commentCmd = program.command("comment").description("add and list comments on tickets (append-only)");

  commentCmd
    .command("add")
    .description("add a comment to a ticket")
    .option(...PROJECT_OPTION)
    .requiredOption("--ticket <title>", "ticket title")
    .requiredOption("--body <text>", "the comment (max 10000 chars)")
    .option("--author <name>", "who wrote it, such as a name or \"claude\"")
    .action(async (cmdOpts: ProjectOptions & { ticket: string; body: string; author?: string }, cmd: Command) => {
      const opts = cmd.optsWithGlobals<GlobalOptions>();
      const body = validateCommentBody(cmdOpts.body);
      const author = validateCommentAuthor(cmdOpts.author);
      await withProject(opts, cmdOpts.project, async (db, project) => {
        const ticket = await requireTicket(db, project.id, cmdOpts.ticket);
        const comment = await addComment(db, project.id, ticket.id, { body, author });
        printResult(opts, comment, `Added a comment to "${ticket.title}"`, String(comment.id));
      });
    });

  commentCmd
    .command("list")
    .description("list a ticket's comments, oldest first")
    .option(...PROJECT_OPTION)
    .requiredOption("--ticket <title>", "ticket title")
    .option("--limit <n>", "maximum number of comments", parseNonNegativeIntOption)
    .option("--offset <n>", "number of comments to skip", parseNonNegativeIntOption)
    .action(async (cmdOpts: ProjectOptions & { ticket: string; limit?: number; offset?: number }, cmd: Command) => {
      const opts = cmd.optsWithGlobals<GlobalOptions>();
      await withProject(opts, cmdOpts.project, async (db, project) => {
        const ticket = await requireTicket(db, project.id, cmdOpts.ticket);
        const comments = await listComments(db, ticket.id, cmdOpts.limit, cmdOpts.offset);
        const none = comments.length === 0 && (await listComments(db, ticket.id, 1)).length === 0;
        printRows(opts, comments, {
          // One line per comment: line breaks in it shown as \n
          quiet: (c) => escapeControls(c.body),
          empty: emptyPage("comments", cmdOpts, none),
          headers: ["#", "Author", "Created At", "Comment"],
          // The comment's place among all of the ticket's, on any page
          row: (c, i) => [String((cmdOpts.offset ?? 0) + i + 1), c.author ?? "", c.created_at, c.body],
        });
      });
    });
}
