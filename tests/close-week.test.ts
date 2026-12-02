import { describe, expect, it } from "vitest";
import { closeWeek, createTask, getWeek, updateTask } from "@/server/modules/planner/service";
import { carryOverCandidates } from "@/components/planner/close-week-dialog";
import { createUser } from "./helpers";

const week = { isoYear: 2026, isoWeek: 42 };
const next = { isoYear: 2026, isoWeek: 43 };
const reason = "Moved to next week";

async function seeded() {
  const owner = await createUser();
  const report = await createTask(owner.id, week, { title: "Write report" });
  const dentist = await createTask(owner.id, week, { title: "Dentist", assignedDate: "2026-10-14" });
  const gym = await createTask(owner.id, week, { title: "Gym" });
  const done = await createTask(owner.id, week, { title: "Pay rent" });
  await updateTask(owner.id, done.id, { status: "done" }, undefined);
  const skipped = await createTask(owner.id, week, { title: "Call bank" });
  await updateTask(owner.id, skipped.id, { status: "skipped", skippedReason: "Closed today" }, undefined);
  return { owner, report, dentist, gym, done, skipped };
}

describe("closing a week", () => {
  it("carries the chosen tasks to the bottom of next week's list, unplanned and linked", async () => {
    const { owner, report, dentist, gym, skipped } = await seeded();
    const existing = await createTask(owner.id, next, { title: "Already planned", assignedDate: "2026-10-20" });

    const result = await closeWeek(owner.id, week, { taskIds: [dentist.id, skipped.id, report.id], skippedReason: reason });
    expect(result.nextWeek).toEqual(next);

    const nextView = await getWeek(owner.id, next);
    expect(nextView.tasks.map((t) => [t.title, t.kind, t.assignedDate, t.status, t.carriedOverFromTaskId])).toEqual([
      ["Already planned", "ad_hoc", "2026-10-20", "open", null],
      // In the week's order, after what was there.
      ["Write report", "weekly", null, "open", report.id],
      ["Dentist", "weekly", null, "open", dentist.id],
      ["Call bank", "weekly", null, "open", skipped.id],
    ]);
    expect(nextView.tasks.slice(1).every((t) => t.position > existing.position)).toBe(true);

    // Open originals are skipped as moved; skipped ones keep their reason; unchosen ones stay as they were.
    const closed = await getWeek(owner.id, week);
    const byTitle = new Map(closed.tasks.map((t) => [t.title, t]));
    expect(byTitle.get("Write report")).toMatchObject({ status: "skipped", skippedReason: reason });
    expect(byTitle.get("Dentist")).toMatchObject({ status: "skipped", skippedReason: reason, assignedDate: "2026-10-14" });
    expect(byTitle.get("Call bank")).toMatchObject({ status: "skipped", skippedReason: "Closed today" });
    expect(byTitle.get("Gym")).toMatchObject({ status: "open", id: gym.id });
    expect(closed.carriedOverTaskIds.sort()).toEqual([report.id, dentist.id, skipped.id].sort());
  });

  it("creates next week when needed, also across the year boundary", async () => {
    const owner = await createUser();
    const last = { isoYear: 2026, isoWeek: 53 };
    const task = await createTask(owner.id, last, { title: "Plan the year" });
    const result = await closeWeek(owner.id, last, { taskIds: [task.id], skippedReason: reason });
    expect(result.nextWeek).toEqual({ isoYear: 2027, isoWeek: 1 });
    const view = await getWeek(owner.id, { isoYear: 2027, isoWeek: 1 });
    expect(view.version).toBe(1);
    expect(view.tasks).toMatchObject([{ title: "Plan the year", carriedOverFromTaskId: task.id }]);
  });

  it("closes without carrying anything when none are chosen", async () => {
    const { owner } = await seeded();
    const result = await closeWeek(owner.id, week, { taskIds: [], skippedReason: reason });
    expect(result).toMatchObject({ carried: [], skipped: [] });
    expect((await getWeek(owner.id, next)).version).toBe(0);
    expect((await getWeek(owner.id, week)).tasks.filter((t) => t.status === "open")).toHaveLength(3);
  });

  it("never duplicates a task when the week is closed again", async () => {
    const { owner, report, gym } = await seeded();
    await closeWeek(owner.id, week, { taskIds: [report.id], skippedReason: reason });
    const again = await closeWeek(owner.id, week, { taskIds: [report.id, gym.id], skippedReason: reason });
    expect(again.carried.map((t) => t.carriedOverFromTaskId)).toEqual([gym.id]);
    expect((await getWeek(owner.id, next)).tasks.map((t) => t.title)).toEqual(["Write report", "Gym"]);

    // Even after the copy moved on to a later week.
    const [copy] = (await getWeek(owner.id, next)).tasks;
    await updateTask(owner.id, copy.id, { week: { isoYear: 2026, isoWeek: 45 } }, undefined);
    const third = await closeWeek(owner.id, week, { taskIds: [report.id], skippedReason: reason });
    expect(third.carried).toEqual([]);
  });

  it("leaves the week editable after closing", async () => {
    const { owner, report } = await seeded();
    await closeWeek(owner.id, week, { taskIds: [report.id], skippedReason: reason });
    const added = await createTask(owner.id, week, { title: "Late addition" });
    expect(added.status).toBe("open");
    const reopened = await updateTask(owner.id, report.id, { status: "done" }, undefined);
    expect(reopened.status).toBe("done");
  });

  it("refuses done tasks and tasks of other weeks or users", async () => {
    const { owner, done } = await seeded();
    const elsewhere = await createTask(owner.id, next, { title: "Next week's" });
    const stranger = await createUser();
    const theirs = await createTask(stranger.id, week, { title: "Not yours" });
    for (const id of [done.id, elsewhere.id, theirs.id]) {
      await expect(closeWeek(owner.id, week, { taskIds: [id], skippedReason: reason })).rejects.toMatchObject({
        status: 422,
      });
    }
    expect((await getWeek(owner.id, next)).tasks).toHaveLength(1);
  });

  it("offers open tasks first, then skipped ones, leaving out done and already carried tasks", async () => {
    const { owner, report } = await seeded();
    await closeWeek(owner.id, week, { taskIds: [report.id], skippedReason: reason });
    const candidates = carryOverCandidates(await getWeek(owner.id, week));
    expect(candidates.map((t) => [t.title, t.status])).toEqual([
      ["Dentist", "open"],
      ["Gym", "open"],
      ["Call bank", "skipped"],
    ]);
  });
});
