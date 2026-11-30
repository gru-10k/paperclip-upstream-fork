import { describe, expect, it, vi } from "vitest";
import {
  assertIssueCompletionDependenciesClear,
  wouldCreateDependencyCycle,
} from "../services/issues.js";

/**
 * PAL-38 stage 2 item 1 + item 3: failure-catching unit tests for the
 * server-side completion guard and dependency-cycle rejection. Mocks the
 * drizzle query surface used by each function; no real DB required.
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

describe("wouldCreateDependencyCycle", () => {
  it("rejects a direct self-edge", async () => {
    const db = mockDb([]);
    // issueId === relatedIssueId is rejected before any query.
    const result = await wouldCreateDependencyCycle(db, "company-1", "issue-A", "issue-A");
    expect(result).toBe(true);
  });

  it("detects a cycle: proposed edge A-blocks-B, but B already (transitively) blocks A", async () => {
    // Proposed: issueId="issue-A" blocks relatedIssueId="issue-B".
    // Walk forward from issue-B: issue-B already blocks issue-C (hop 1),
    // and issue-C already blocks issue-A (hop 2) -> cycle detected.
    const db = mockDb([
      [{ nextId: "issue-C" }],
      [{ nextId: "issue-A" }],
    ]);
    const result = await wouldCreateDependencyCycle(db, "company-1", "issue-A", "issue-B");
    expect(result).toBe(true);
  });

  it("allows a non-cyclic edge when the forward walk never reaches issueId", async () => {
    const db = mockDb([[{ nextId: "issue-C" }], []]);
    const result = await wouldCreateDependencyCycle(db, "company-1", "issue-A", "issue-B");
    expect(result).toBe(false);
  });
});
