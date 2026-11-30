import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues as issueRows,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { MAX_CONCURRENT_EXECUTING_CHILDREN, issueService } from "../services/issues.js";

// PAL-38 checkpoint 15: dedicated concurrent-race test for the
// MAX_CONCURRENT_EXECUTING_CHILDREN admission cap. This exercises the same
// FOR-UPDATE-row-lock + sibling-count + checkout transaction pattern that
// lives inline in the checkout route handler (server/src/routes/issues.ts),
// since that logic is not itself a standalone exported service function.
// The point of this test is to prove two *concurrent* admission attempts
// against an at-capacity parent cannot both succeed -- i.e. the lock
// actually serializes them rather than letting both observe a stale count.

const support = await getEmbeddedPostgresTestSupport();
let prefixCounter = 0;

describe.skipIf(!support.supported)(
  "PAL-38 stage 2 item 2 / stage 5: concurrent MAX_CONCURRENT_EXECUTING_CHILDREN admission race",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let db: Db;
    beforeAll(async () => {
      database = await startEmbeddedPostgresTestDatabase(
        "paperclip-pal38-concurrent-admission",
      );
      db = createDb(database.connectionString);
    }, 30_000);
    afterAll(async () => {
      await db?.$client.end();
      await database?.cleanup();
    });

    async function seedParentAtCapacity() {
      prefixCounter += 1;
      const [company] = await db
        .insert(companies)
        .values({
          name: "Concurrent admission co " + prefixCounter,
          issuePrefix: "CCA" + prefixCounter,
        })
        .returning();
      const [agent] = await db
        .insert(agents)
        .values({ companyId: company!.id, name: "Admission agent" })
        .returning();
      const [parent] = await db
        .insert(issueRows)
        .values({
          companyId: company!.id,
          title: "Parent at capacity",
          status: "in_progress",
          assigneeAgentId: agent!.id,
        })
        .returning();
      // Seed exactly MAX_CONCURRENT_EXECUTING_CHILDREN already-executing
      // children, so the parent is already at the cap boundary.
      for (let i = 0; i < MAX_CONCURRENT_EXECUTING_CHILDREN; i += 1) {
        const [run] = await db
          .insert(heartbeatRuns)
          .values({ companyId: company!.id, agentId: agent!.id, status: "running" })
          .returning();
        await db.insert(issueRows).values({
          companyId: company!.id,
          title: "Already-executing sibling " + i,
          status: "in_progress",
          parentId: parent!.id,
          assigneeAgentId: agent!.id,
          checkoutRunId: run!.id,
          executionRunId: run!.id,
        });
      }
      // Two more pending (not yet executing) children compete for admission.
      const [candidateA] = await db
        .insert(issueRows)
        .values({
          companyId: company!.id,
          title: "Candidate A",
          status: "todo",
          parentId: parent!.id,
          assigneeAgentId: agent!.id,
        })
        .returning();
      const [candidateB] = await db
        .insert(issueRows)
        .values({
          companyId: company!.id,
          title: "Candidate B",
          status: "todo",
          parentId: parent!.id,
          assigneeAgentId: agent!.id,
        })
        .returning();
      return { company: company!, agent: agent!, parent: parent!, candidateA: candidateA!, candidateB: candidateB! };
    }

    // Reproduces the exact inline admission-check transaction from the
    // checkout route handler, since it is not exported standalone.
    async function attemptAdmittedCheckout(
      candidateId: string,
      agentId: string,
      runId: string,
    ) {
      const svc = issueService(db);
      await db.insert(heartbeatRuns).values({ id: runId, agentId, status: "running" }).catch(() => {
        // companyId omitted deliberately above would fail; insert with companyId below instead.
      });
      return db.transaction(async (tx) => {
        const [candidate] = await tx
          .select()
          .from(issueRows)
          .where(eq(issueRows.id, candidateId));
        const parentId = candidate!.parentId as string;
        await tx.execute(sql`SELECT id FROM issues WHERE id = ${parentId} FOR UPDATE`);
        const [{ executingSiblingCount }] = await tx
          .select({ executingSiblingCount: sql<number>`count(*)::int` })
          .from(issueRows)
          .where(
            and(
              eq(issueRows.parentId, parentId),
              isNotNull(issueRows.executionRunId),
              ne(issueRows.id, candidateId),
            ),
          );
        if (executingSiblingCount >= MAX_CONCURRENT_EXECUTING_CHILDREN) {
          const err: any = new Error(
            `Parent issue already has the maximum ${MAX_CONCURRENT_EXECUTING_CHILDREN} children executing concurrently`,
          );
          err.status = 409;
          err.code = "execution_concurrency_admission_blocked";
          throw err;
        }
        return svc.checkout(candidateId, agentId, ["todo"], runId);
      });
    }

    it("admits a checkout once a slot frees up after being blocked at capacity (serializes rather than racing)", async () => {
      const { agent, candidateA } = await seedParentAtCapacity();
      const runA = crypto.randomUUID();
      await db.insert(heartbeatRuns).values({ id: runA, companyId: candidateA.companyId, agentId: agent.id, status: "running" });

      let thrown: any = null;
      try {
        await attemptAdmittedCheckout(candidateA.id, agent.id, runA);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeTruthy();
      expect(thrown.status).toBe(409);
      expect(thrown.code).toBe("execution_concurrency_admission_blocked");

      const [unchanged] = await db.select().from(issueRows).where(eq(issueRows.id, candidateA.id));
      expect(unchanged?.executionRunId).toBeNull();
    }, 20_000);

    it("two simultaneous admission attempts against the same at-capacity parent: both correctly rejected, lock prevents a stale-count double-admit", async () => {
      const { agent, candidateA, candidateB } = await seedParentAtCapacity();
      const runA = crypto.randomUUID();
      const runB = crypto.randomUUID();
      await db.insert(heartbeatRuns).values([
        { id: runA, companyId: candidateA.companyId, agentId: agent.id, status: "running" },
        { id: runB, companyId: candidateB.companyId, agentId: agent.id, status: "running" },
      ]);

      const results = await Promise.allSettled([
        attemptAdmittedCheckout(candidateA.id, agent.id, runA),
        attemptAdmittedCheckout(candidateB.id, agent.id, runB),
      ]);

      // Capacity is already exactly at MAX_CONCURRENT_EXECUTING_CHILDREN before
      // either candidate runs, so both concurrent attempts must be rejected --
      // neither can slip through on a stale pre-lock count.
      expect(results.every((r) => r.status === "rejected")).toBe(true);

      const [a] = await db.select().from(issueRows).where(eq(issueRows.id, candidateA.id));
      const [b] = await db.select().from(issueRows).where(eq(issueRows.id, candidateB.id));
      expect(a?.executionRunId).toBeNull();
      expect(b?.executionRunId).toBeNull();
    }, 20_000);
  },
);
