import { z } from "zod";
import { DIMENSIONS } from "../domain/scores.js";

// What each tool returns, advertised as its outputSchema and sent as
// structuredContent next to the JSON text. The schemas are exact (no
// additional properties): test/mcp/structured-output.test.ts calls every
// tool, so a field added to a result without its schema fails there.

const score = z.number().int();
const timestamp = z.string().describe("ISO timestamp");
const tagPair = z.object({ prefix: z.string(), value: z.string() });
const percentiles = z.object({
  count: z.number().int(),
  p50: z.number().nullable(),
  p85: z.number().nullable(),
  p95: z.number().nullable(),
});

const project = z.object({
  id: z.number().int(),
  project_uuid: z.string(),
  name: z.string(),
  created_at: timestamp,
});

const ticket = z.object({
  id: z.number().int(),
  ticket_uuid: z.string(),
  project_id: z.number().int(),
  title: z.string(),
  description: z.string().nullable(),
  benefit: score,
  penalty: score,
  estimate: score,
  risk: score,
  created_at: timestamp,
  updated_at: timestamp,
});

const tag = z.object({
  id: z.number().int(),
  project_id: z.number().int(),
  prefix: z.string(),
  value: z.string(),
  created_at: timestamp,
  updated_at: timestamp,
});

const revision = z.object({
  id: z.number().int(),
  ticket_id: z.number().int(),
  title: z.string(),
  description: z.string().nullable(),
  benefit: score,
  penalty: score,
  estimate: score,
  risk: score,
  tags: z.array(tagPair),
  revised_at: timestamp,
});

const comment = z.object({
  id: z.number().int(),
  ticket_id: z.number().int(),
  body: z.string(),
  author: z.string().nullable(),
  created_at: timestamp,
});

const weights = z.object({
  project_id: z.number().int(),
  w1: z.number(),
  w2: z.number(),
  w3: z.number(),
  w4: z.number(),
});

const deleted = z.object({ deleted: z.literal(true) });

const weightValues = z.object({ w1: z.number(), w2: z.number(), w3: z.number(), w4: z.number() });

// Two rankings compared (src/calculations/scenario.ts compareRankings)
const rankingComparison = <C extends string>(changes: [C, ...C[]]) =>
  z.object({
    total: z.number().int().describe("Tickets in the scenario's ranking"),
    moved: z.number().int().describe("Tickets whose rank changed, not counting added and removed ones"),
    top: z.array(z.object({ rank: z.number().int(), title: z.string(), priority: z.number() })),
    tickets: z.array(z.object({
      title: z.string(),
      baselineRank: z.number().int().nullable(),
      scenarioRank: z.number().int().nullable(),
      rankChange: z.number().int().nullable().describe("Positions moved up (negative: down); null for added and removed tickets"),
      baselinePriority: z.number().nullable(),
      scenarioPriority: z.number().nullable(),
      change: z.enum(changes).optional().describe("How the scenario touches this ticket itself"),
    })),
  });

export const outputSchemas = {
  server_version: z.object({ version: z.string() }),

  project_create: project,
  project_list: z.array(project),
  project_delete: deleted,
  project_history: z.array(revision.extend({ ticket_title: z.string().describe("The ticket's current title") })),

  ticket_create: ticket,
  ticket_list: z.object({
    total: z.number().int().describe("Matching tickets, before limit and offset"),
    offset: z.number().int(),
    items: z.array(ticket.extend({
      value: z.number().describe("benefit + penalty"),
      cost: z.number().describe("estimate + risk"),
      priority: z.number().describe("value / cost, rounded to 2 decimals"),
    })),
  }),
  ticket_update: ticket,
  ticket_upsert: z.object({ ticket, action: z.enum(["created", "updated", "unchanged"]) }),
  ticket_delete: deleted,
  ticket_history: z.array(revision),

  comment_add: comment,
  comment_list: z.array(comment),

  tag_create: tag,
  tag_assign: z.array(z.object({
    ticket: z.string(),
    tag: z.string().describe("prefix:value"),
    status: z.enum(["assigned", "already_assigned"]),
    replaced: z.array(z.string()).optional().describe("Values of the same prefix this tag replaced"),
    tagCreated: z.literal(true).optional(),
  })),
  tag_remove: z.object({ ticket: z.string(), tag: z.string(), status: z.enum(["removed", "was_not_assigned"]) }),
  tag_list: z.array(tag),
  tag_delete: z.object({ deleted: z.literal(true), tag: z.string() }),
  tag_rename: tag,

  weight_get: weights,
  weight_set: weights,
  weight_reset: weights,

  calc_priority: z.array(z.object({
    title: z.string(),
    priority: z.number().describe("Unweighted value / cost"),
    weighted: z.number().describe("value / cost with the weights applied"),
    blockedBy: z.array(z.string()).optional().describe("Open tickets that block this one (blocks, depends-on); absent when none do"),
  })),
  calc_weights: z.array(z.object({
    title: z.string(),
    relativeBenefit: z.number(),
    relativePenalty: z.number(),
    relativeEstimate: z.number(),
    relativeRisk: z.number(),
  })),

  simulate: rankingComparison(["scores", "added", "removed"]).extend({
    baselineWeights: weightValues,
    scenarioWeights: weightValues,
  }),
  explain_priority: z.object({
    title: z.string(),
    scores: z.object({ benefit: score, penalty: score, estimate: score, risk: score }),
    weights: weightValues,
    weightedValue: z.number().describe("w1 × benefit + w2 × penalty"),
    weightedCost: z.number().describe("w3 × estimate + w4 × risk"),
    formula: z.string(),
    priority: z.number(),
    rank: z.number().int(),
    of: z.number().int(),
    target: z.object({
      top: z.number().int(),
      reached: z.boolean(),
      priorityToBeat: z.number().nullable().describe("Priority of the ticket holding that rank now"),
      options: z.array(z.object({
        dimension: z.enum(DIMENSIONS),
        from: score,
        to: score,
        priority: z.number(),
        rank: z.number().int(),
      })).describe("The smallest change of one score that reaches the rank, per score where one does"),
    }),
  }),

  apply_changes: z.object({
    applied: z.boolean().describe("false for a dry run: nothing was written"),
    operations: z.array(z.discriminatedUnion("op", [
      z.object({ op: z.literal("ticket_create"), title: z.string() }),
      z.object({
        op: z.literal("ticket_update"),
        title: z.string(),
        changes: z.array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown() })),
      }),
      z.object({ op: z.literal("ticket_delete"), title: z.string() }),
      z.object({
        op: z.literal("tag_assign"),
        ticket: z.string(),
        tag: z.string(),
        status: z.enum(["assigned", "already_assigned"]),
        replaced: z.array(z.string()).optional(),
        tagCreated: z.literal(true).optional(),
      }),
      z.object({ op: z.literal("tag_remove"), ticket: z.string(), tag: z.string(), status: z.enum(["removed", "was_not_assigned"]) }),
      z.object({ op: z.literal("relation_create"), source: z.string(), type: z.string(), target: z.string() }),
      z.object({ op: z.literal("relation_remove"), source: z.string(), type: z.string(), target: z.string() }),
      z.object({ op: z.literal("comment_add"), ticket: z.string(), author: z.string().nullable() }),
    ])).describe("Each operation's outcome, in order"),
    ranking: rankingComparison(["created", "updated", "deleted", "done", "reopened"])
      .describe("The ranking of the open tickets before (baseline) and after the changes (scenario), as simulate ranks; done: the changes closed the ticket, reopened: they reopened it"),
  }),

  plan_capacity: z.object({
    capacity: z.number(),
    effort: z.enum(["estimate", "cost"]),
    used: z.number(),
    remaining: z.number(),
    tickets: z.array(z.object({
      title: z.string(),
      rank: z.number().int().nullable().describe("Rank among the open tickets in scope; null for a blocker from outside it (or excluded)"),
      effort: z.number(),
      weighted: z.number(),
      for: z.array(z.string()).optional().describe("For a blocker pulled in: the tickets it has to come before"),
    })).describe("In the order to work on them"),
    skipped: z.array(z.object({
      title: z.string(),
      rank: z.number().int(),
      effort: z.number(),
      needs: z.number().describe("Its effort with its unplanned blockers"),
    })).describe("Tickets ranked above the last one planned that didn't fit"),
  }),

  suggest_scores: z.object({
    tickets: z.number().int().describe("Tickets in the project"),
    similar: z.array(z.object({
      title: z.string(),
      similarity: z.number().describe("Shared words over all words, 0 to 1"),
      benefit: score,
      penalty: score,
      estimate: score,
      risk: score,
    })).describe("The most similar existing tickets: possible duplicates"),
    references: z.object(Object.fromEntries(DIMENSIONS.map((d) => [
      d,
      z.array(z.object({ score, title: z.string(), description: z.string().nullable() })),
    ]))).describe("Per dimension and score, the existing ticket closest to the new one"),
    distribution: z.array(z.object({ dimension: z.string(), counts: z.record(z.string(), z.number().int()) })),
    sampling: z.enum(["used", "unsupported", "failed"]).optional()
      .describe("With sample: whether the client's model gave scores"),
    suggestion: z.object({ benefit: score, penalty: score, estimate: score, risk: score, reasoning: z.string().optional() }).optional()
      .describe("The client's model's scores, with sample"),
  }),

  report_summary: z.object({
    totalTickets: z.number().int(),
    byState: z.record(z.string(), z.number().int()),
    withoutState: z.number().int(),
    topByPriority: z.array(z.object({ title: z.string(), priority: z.number() })),
  }),
  dashboard_version: z.object({
    version: z.string().describe("Changes whenever the database or the day changes"),
  }),
  report_flow: z.object({
    weeks: z.number().int(),
    from: z.string().describe("First day covered, YYYY-MM-DD"),
    throughput: z.array(z.object({ weekStart: z.string(), done: z.number().int(), partial: z.boolean() })),
    averagePerWeek: z.number().nullable(),
    cycleTimeDays: percentiles,
    leadTimeDays: percentiles,
    inProgress: z.array(z.object({
      ticketId: z.number().int(),
      title: z.string(),
      startedAt: timestamp,
      ageDays: z.number(),
      olderThanP85: z.boolean(),
    })),
  }),
  report_forecast: z.object({
    items: z.number().int(),
    historyDays: z.number().int(),
    doneInHistory: z.number().int(),
    trials: z.number().int(),
    outcomes: z.array(z.object({
      likelihood: z.number().int().describe("Percent of the runs done by then"),
      days: z.number().int().nullable().describe("Days from today; null when not within ten years"),
      date: z.string().nullable().describe("YYYY-MM-DD"),
    })),
  }),
  report_estimates: z.object({
    tickets: z.number().int(),
    withoutCycleTime: z.number().int(),
    reEstimated: z.number().int(),
    byEstimate: z.array(z.object({
      estimate: score,
      count: z.number().int(),
      p50: z.number().nullable(),
      p85: z.number().nullable(),
    })),
    correlation: z.number().nullable().describe("Spearman's rank correlation, -1 to 1"),
    verdict: z.string(),
  }),
  report_changes: z.object({
    since: timestamp,
    now: timestamp,
    openThen: z.number().int(),
    openNow: z.number().int(),
    changes: z.array(z.object({
      ticketId: z.number().int(),
      title: z.string(),
      rankThen: z.number().int().nullable(),
      rankNow: z.number().int().nullable(),
      priorityThen: z.number().nullable(),
      priorityNow: z.number().nullable(),
      reasons: z.array(z.string()),
    })),
    shifted: z.number().int(),
    deleted: z.array(z.string()),
  }),
  report_times: z.object({
    tickets: z.array(z.object({
      ticketId: z.number().int(),
      ticketTitle: z.string(),
      leadTimeDays: z.number().nullable(),
      cycleTimeDays: z.number().nullable(),
    })),
    averageLeadTimeDays: z.number().nullable(),
    averageCycleTimeDays: z.number().nullable(),
  }),
  report_health: z.object({
    totalTickets: z.number().int(),
    doneTickets: z.number().int(),
    openTickets: z.number().int(),
    highPriorityCount: z.number().int(),
    lowPriorityCount: z.number().int(),
    highToLowRatio: z.number().nullable(),
    totalBacklogCost: z.number(),
    staleDays: z.number().int(),
    staleTickets: z.array(z.object({
      title: z.string(),
      scoredAt: z.string().describe("When its scores last changed, or it was created"),
      days: z.number().int().describe("Days since then"),
    })).describe("Open tickets not re-scored for staleDays, oldest first"),
  }),
  report_distribution: z.array(z.object({
    dimension: z.string(),
    counts: z.record(z.string(), z.number().int()).describe("Tickets per score"),
  })),
  report_group: z.array(z.object({ value: z.string(), ticketCount: z.number().int(), averagePriority: z.number() })),

  event_log: z.array(z.object({
    timestamp,
    type: z.enum(["ticket_created", "ticket_updated", "ticket_deleted", "tag_added", "tag_removed", "comment_added"]),
    ticketId: z.number().int(),
    ticketTitle: z.string(),
    detail: z.record(z.string(), z.unknown()),
    sequence: z.number().int().describe("Pass the last one as after to poll"),
  })),
  project_diff: z.object({
    since: timestamp,
    now: timestamp,
    newTickets: z.array(z.object({ id: z.number().int(), title: z.string(), priority: z.number() })),
    updatedTickets: z.array(z.object({
      ticketId: z.number().int(),
      title: z.string(),
      changes: z.array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown() })),
    })),
    deletedTickets: z.array(z.object({ id: z.number().int(), title: z.string() })),
    tagChanges: z.array(z.object({
      ticketId: z.number().int(),
      ticketTitle: z.string(),
      added: z.array(z.string()),
      removed: z.array(z.string()),
    })),
    newComments: z.array(z.object({
      ticketId: z.number().int(),
      ticketTitle: z.string(),
      author: z.string().nullable(),
      body: z.string(),
      createdAt: timestamp,
    })).describe("Comments added since, oldest first"),
  }),

  import_csv: z.object({ imported: z.number().int() }),
  import_json: z.object({
    imported: z.number().int(),
    tagsCreated: z.number().int(),
    relationsCreated: z.number().int(),
    relationsSkipped: z.array(z.object({ source: z.string(), type: z.string(), target: z.string(), reason: z.string() })).optional()
      .describe("Relations of the file left out because the others contradict them (reversed, contradicting, or closing a cycle), with why"),
    weights: weightValues.optional()
      .describe("The file's weights, which replaced the project's"),
    projectCreated: z.boolean(),
  }),

  relation_create: z.object({ created: z.literal(true), source: z.string(), type: z.string(), target: z.string() }),
  relation_remove: z.object({ removed: z.literal(true) }),
  relation_list: z.array(z.object({
    id: z.number().int(),
    relation_type: z.string(),
    ticket_id: z.number().int(),
    ticket_title: z.string(),
    direction: z.enum(["outgoing", "incoming", "both"]),
  })),
  relation_list_all: z.array(z.object({
    id: z.number().int(),
    source_id: z.number().int(),
    source_title: z.string(),
    target_id: z.number().int(),
    target_title: z.string(),
    relation_type: z.string(),
  })),
} satisfies Record<string, z.ZodType>;
