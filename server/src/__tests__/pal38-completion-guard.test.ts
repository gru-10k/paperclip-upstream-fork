import { describe, expect, it, vi } from "vitest";
import { assertIssueCompletionDependenciesClear } from "../services/issues.js";

/**
 * PAL-38 stage 2 item 1: failure-catching unit tests for the server-side
 * completion guard. Mocks the drizzle query surface used by the function;
 * no real DB required.
 *
 * Note: dependency-cycle rejection (originally planned as a new
 * wouldCreateDependencyCycle primitive here) was found, on re-audit of the
 * live upstream source, to already exist and be correctly implemented as
 * assertNoBlockingCycles()/syncBlockedByIssueIds() with real row-level
 * locking (SELECT ... FOR UPDATE) in this same file. That duplicate,
 * inferior (non-locked) primitive was removed rather than shipped.
 */

function mockDb(responses: unknown[][]) {
  let call = 0;
  const builder: any = {
    select: vi.fn(() => builder),
    from: vi.fn(() => builder),
    innerJoin: vi.fn(() => builder),
    where: vi.fn(() => builder),
    then: (resolve: (rows: unknown[]) => unknown) => {
      const rows = responses[call] ?? [];
      call += 1;
      return Promise.resolve(resolve(rows));
    },
  };
  return builder;
}

describe("assertIssueCompletionDependenciesClear", () => {
  it("passes when there are no non-terminal children and no unresolved blockers", async () => {
    const db = mockDb([[], []]);
    const result = await assertIssueCompletionDependenciesClear(db, "company-1", "issue-1");
    expect(result).toEqual({ ok: true });
  });

  it("fails closed on a non-terminal required child, before checking dependencies", async () => {
    const db = mockDb([[{ id: "child-1", status: "in_progress" }]]);
    const result = await assertIssueCompletionDependenciesClear(db, "company-1", "issue-1");
    expect(result).toMatchObject({
      ok: false,
      reason: "nonterminal_children",
      blockingIssueIds: ["child-1"],
    });
  });

  it("fails closed on an unresolved (non-done) blocking dependency", async () => {
    const db = mockDb([
      [],
      [{ blockerIssueId: "blocker-1", blockerStatus: "blocked" }],
    ]);
    const result = await assertIssueCompletionDependenciesClear(db, "company-1", "issue-1");
    expect(result).toMatchObject({
      ok: false,
      reason: "unresolved_blockers",
      blockingIssueIds: ["blocker-1"],
    });
  });

  it("does not treat a cancelled (not done) blocker as resolved", async () => {
    const db = mockDb([
      [],
      [{ blockerIssueId: "blocker-1", blockerStatus: "cancelled" }],
    ]);
    const result = await assertIssueCompletionDependenciesClear(db, "company-1", "issue-1");
    expect(result.ok).toBe(false);
  });
});
