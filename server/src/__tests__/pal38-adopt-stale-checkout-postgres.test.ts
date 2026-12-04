import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
let prefixCounter = 0;

describe.skipIf(!support.supported)(
  "PAL-38 stage 3: adoptStaleCheckoutRun real transaction path",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let db: Db;
    beforeAll(async () => {
      database = await startEmbeddedPostgresTestDatabase(
        "paperclip-pal38-stale-checkout",
      );
      db = createDb(database.connectionString);
    }, 30_000);
    afterAll(async () => {
      await db?.$client.end();
      await database?.cleanup();
    });

    async function seedIssue(opts: {
      recordedRef?: string | null;
      predecessorStatus?: string;
      deletePredecessorRun?: boolean;
    }) {
      prefixCounter += 1;
      const [company] = await db
        .insert(companies)
        .values({
          name: "Stale checkout co " + prefixCounter,
          issuePrefix: "STL" + prefixCounter,
        })
        .returning();
      const [agent] = await db
        .insert(agents)
        .values({ companyId: company!.id, name: "Checkout agent" })
        .returning();
      const [predecessorRun] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company!.id,
          agentId: agent!.id,
          status: opts.predecessorStatus ?? "running",
          contextSnapshot:
            opts.recordedRef === undefined
              ? null
              : { workspaceRef: opts.recordedRef },
        })
        .returning();
      const [issue] = await db
        .insert(issues)
        .values({
          companyId: company!.id,
          title: "Stale checkout target",
          status: "in_progress",
          assigneeAgentId: agent!.id,
          checkoutRunId: predecessorRun!.id,
          executionRunId: predecessorRun!.id,
        })
        .returning();
      if (opts.deletePredecessorRun) {
        await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, predecessorRun!.id));
      }
      return { company: company!, agent: agent!, predecessorRun: predecessorRun!, issue: issue! };
    }

    it("claims a stale checkout lock when the predecessor is terminal, via checkout()'s earlier clearCheckoutRunIfTerminal reconciliation (not adoptStaleCheckoutRun itself -- see test below for that path)", async () => {
      const { agent, issue, predecessorRun } = await seedIssue({
        predecessorStatus: "failed",
      });
      const svc = issueService(db);
      const successorRunId = crypto.randomUUID();
      await db.insert(heartbeatRuns).values({
        id: successorRunId,
        companyId: issue.companyId,
        agentId: agent.id,
        status: "running",
      });
      const result = await svc.checkout(issue.id, agent.id, ["in_progress"], successorRunId);
      expect(result).toBeTruthy();
      const [updated] = await db.select().from(issues).where(eq(issues.id, issue.id));
      expect(updated?.checkoutRunId).toBe(successorRunId);
      expect(predecessorRun.id).not.toBe(successorRunId);
    }, 20_000);

    it("rejects a handoff claim with 'Handoff artifact ref mismatch' when the declared ref disagrees, for a non-terminal predecessor (real adoptStaleCheckoutRun ref-check path, real 409)", async () => {
      const { agent, issue } = await seedIssue({
        predecessorStatus: "running",
        recordedRef: "git:refs/heads/predecessor-branch",
      });
      const svc = issueService(db);
      const successorRunId = crypto.randomUUID();
      await db.insert(heartbeatRuns).values({
        id: successorRunId,
        companyId: issue.companyId,
        agentId: agent.id,
        status: "running",
      });

      let thrown: any = null;
      try {
        await svc.checkout(issue.id, agent.id, ["in_progress"], successorRunId, { declaredWorkspaceRef: "git:refs/heads/wrong-branch" });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeTruthy();
      expect(thrown.status).toBe(409);
      expect(thrown.message).toBe("Handoff artifact ref mismatch");

      const [unchanged] = await db.select().from(issues).where(eq(issues.id, issue.id));
      expect(unchanged?.checkoutRunId).toBe(issue.checkoutRunId);
    }, 20_000);

    it("successfully adopts via the real adoptStaleCheckoutRun update when the predecessor's heartbeat run no longer exists at all and the declared ref matches", async () => {
      const { agent, issue, predecessorRun } = await seedIssue({
        recordedRef: "git:refs/heads/predecessor-branch",
        deletePredecessorRun: true,
      });
      const svc = issueService(db);
      const successorRunId = crypto.randomUUID();
      await db.insert(heartbeatRuns).values({
        id: successorRunId,
        companyId: issue.companyId,
        agentId: agent.id,
        status: "running",
      });

      const result = await svc.checkout(
        issue.id,
        agent.id,
        ["in_progress"],
        successorRunId,
        { declaredWorkspaceRef: "git:refs/heads/predecessor-branch" },
      );
      expect(result).toBeTruthy();
      const [updated] = await db.select().from(issues).where(eq(issues.id, issue.id));
      expect(updated?.checkoutRunId).toBe(successorRunId);
      expect(predecessorRun.id).not.toBe(successorRunId);
    }, 20_000);
  },
);
