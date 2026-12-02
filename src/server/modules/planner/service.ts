import "server-only";
import type { Executor } from "@/server/db";
import type { Task } from "@/server/db/schema";
import { HttpError, notFound, VersionConflict } from "@/server/http";
import { contentValue } from "@/server/modules/encryption/content";
import { withContentAccess } from "@/server/modules/encryption/service";
import type {
  CloseWeekResult,
  TaskDto,
  TaskKind,
  TaskStatus,
  WeekDto,
  WeekNotesDto,
  WeekSummaryDto,
} from "@/lib/api-types";
import { moveTask, nextPositions, PlacementError, type Placement, type TaskMove } from "@/lib/task-order";
import { compareWeeks, isValidWeekKey, shiftWeek, weekDates, weekStartDate, type WeekKey } from "@/lib/weeks";
import * as repo from "./repository";

/*
 * Content (task titles, skipped reasons, direction, notes) is stored as the client sends it:
 * plain text, or encrypted envelopes when the owner turned encryption on. Every function takes
 * the unlock proof the client sent; encrypted notebooks refuse requests without a valid one.
 */
type Proof = string | null | undefined;

export function assertWeekKey(key: WeekKey) {
  if (!isValidWeekKey(key)) throw new HttpError(404, "No such ISO week");
}

export function toTaskDto(task: Task): TaskDto {
  return {
    id: task.id,
    title: task.title,
    kind: task.kind,
    assignedDate: task.assignedDate,
    status: task.status,
    skippedReason: task.skippedReason,
    position: task.position,
    dayPosition: task.dayPosition,
    version: task.version,
    callId: task.callId,
    carriedOverFromTaskId: task.carriedOverFromTaskId,
  };
}

async function readWeek(ex: Executor, userId: string, key: WeekKey): Promise<WeekDto> {
  const week = await repo.findWeek(ex, userId, key);
  const [taskRows, processedCalls] = week
    ? await Promise.all([repo.listTasks(ex, week.id), repo.listProcessedCallsForWeek(ex, userId, key)])
    : [[], []];
  const carriedOverTaskIds = await repo.listCarriedOverSourceIds(
    ex,
    userId,
    taskRows.map((task) => task.id),
  );

  return {
    isoYear: key.isoYear,
    isoWeek: key.isoWeek,
    weekStartDate: weekStartDate(key),
    dates: weekDates(key),
    bigPictureDirection: week?.bigPictureDirection ?? "",
    version: week?.version ?? 0,
    notes: week?.notes ?? "",
    notesVersion: week?.notesVersion ?? 0,
    tasks: taskRows.map(toTaskDto),
    carriedOverTaskIds,
    callImports: processedCalls
      .filter((call) => call.importResult && !call.importResult.undoneAt)
      .map((call) => ({
        callId: call.id,
        createdAt: call.createdAt.toISOString(),
        taskCount: call.importResult?.taskIds.length ?? 0,
      })),
  };
}

export async function getWeek(userId: string, key: WeekKey, proof?: Proof): Promise<WeekDto> {
  assertWeekKey(key);
  return withContentAccess(userId, proof, (tx) => readWeek(tx, userId, key));
}

export async function listWeekSummaries(userId: string, isoYear: number, proof?: Proof): Promise<WeekSummaryDto[]> {
  const rows = await withContentAccess(userId, proof, (tx) => repo.listWeeksForYear(tx, userId, isoYear));
  return rows.map((row) => ({
    isoYear: row.isoYear,
    isoWeek: row.isoWeek,
    weekStartDate: row.weekStartDate,
    bigPictureDirection: row.bigPictureDirection,
    taskCounts: { open: row.open, done: row.done, skipped: row.skipped },
  }));
}

export async function setDirection(
  userId: string,
  key: WeekKey,
  direction: string,
  expectedVersion: number | undefined,
  proof?: Proof,
): Promise<WeekDto> {
  assertWeekKey(key);
  return withContentAccess(userId, proof, async (tx, mode) => {
    const value = contentValue(mode, "week.direction", direction);
    const week = await repo.ensureWeek(tx, userId, key);
    // A never-written week is version 0 to the client; ensureWeek creates it at 1.
    const clientVersion = expectedVersion === 0 ? 1 : expectedVersion;
    const updated = await repo.updateWeekDirection(tx, week.id, clientVersion ?? week.version, value);
    if (!updated) throw new VersionConflict(await readWeek(tx, userId, key));
    return readWeek(tx, userId, key);
  });
}

function assertDateInWeek(key: WeekKey, date: string | null | undefined) {
  if (date && !weekDates(key).includes(date)) {
    throw new HttpError(422, "assignedDate must be a day of this week");
  }
}

export async function createTask(
  userId: string,
  key: WeekKey,
  input: { title: string; assignedDate?: string | null; kind?: TaskKind },
  proof?: Proof,
): Promise<TaskDto> {
  assertWeekKey(key);
  assertDateInWeek(key, input.assignedDate);
  return withContentAccess(userId, proof, async (tx, mode) => {
    const title = contentValue(mode, "task.title", input.title);
    const week = await repo.ensureWeek(tx, userId, key);
    const task = await repo.insertTask(tx, {
      weekId: week.id,
      title,
      assignedDate: input.assignedDate ?? null,
      kind: input.kind ?? (input.assignedDate ? "ad_hoc" : "weekly"),
      ...(await repo.nextTaskPositions(tx, week.id)),
    });
    return toTaskDto(task);
  });
}

export type TaskPatch = {
  title?: string;
  assignedDate?: string | null;
  status?: TaskStatus;
  skippedReason?: string | null;
  /** Move the task to another week: it leaves this week and lands at the bottom of that week's lists. */
  week?: WeekKey;
  /**
   * Drop the task at a spot in its lists (after any day or week change in the same patch).
   * Two spots, one per list, put a task back exactly where it was in both.
   */
  place?: Placement | Placement[];
};

type TaskChanges = Parameters<typeof repo.updateTask>[3];

/**
 * Applies `moves` to `task` among `rows` (the tasks of the week it ends up in, itself included)
 * and records what changed: the task's own day and positions in `changes`, other tasks whose
 * positions shifted in `renumbered`.
 */
function arrangeWeek(rows: Task[], task: Task, moves: TaskMove[], changes: TaskChanges, renumbered: Task[]) {
  let arranged = rows;
  try {
    for (const move of moves) arranged = moveTask(arranged, task.id, move);
  } catch (error) {
    if (error instanceof PlacementError) throw new HttpError(422, error.message);
    throw error;
  }
  const before = new Map(rows.map((row) => [row.id, row]));
  for (const row of arranged) {
    if (row.id === task.id) {
      if (row.assignedDate !== task.assignedDate) changes.assignedDate = row.assignedDate;
      if (row.position !== task.position) changes.position = row.position;
      if (row.dayPosition !== task.dayPosition) changes.dayPosition = row.dayPosition;
    } else {
      const old = before.get(row.id)!;
      if (row.position !== old.position || row.dayPosition !== old.dayPosition) renumbered.push(row);
    }
  }
}

export async function updateTask(
  userId: string,
  taskId: string,
  patch: TaskPatch,
  expectedVersion: number | undefined,
  proof?: Proof,
): Promise<TaskDto> {
  return withContentAccess(userId, proof, async (tx, mode) => {
    const found = await repo.findOwnedTask(tx, userId, taskId);
    if (!found) throw notFound("Task");
    const { task, week } = found;
    const source = { isoYear: week.isoYear, isoWeek: week.isoWeek };
    const target = patch.week ?? source;
    const changingWeek = compareWeeks(target, source) !== 0;
    if (changingWeek) assertWeekKey(target);
    assertDateInWeek(target, patch.assignedDate);

    const changes: TaskChanges = {};
    if (patch.title !== undefined) changes.title = contentValue(mode, "task.title", patch.title);

    // Moving the task: other tasks in its lists may be renumbered too (without new versions).
    const renumbered: Task[] = [];
    const places = patch.place === undefined ? [] : Array.isArray(patch.place) ? patch.place : [patch.place];
    const placeMoves = places.map((place): TaskMove => ({ place }));
    if (changingWeek) {
      // It joins the other week at the bottom of its lists, on the chosen day or none.
      const targetWeek = await repo.ensureWeek(tx, userId, target);
      await repo.lockWeekOrder(tx, targetWeek.id);
      const targetTasks = await repo.listTasks(tx, targetWeek.id);
      const arriving: Task = {
        ...task,
        weekId: targetWeek.id,
        assignedDate: patch.assignedDate ?? null,
        ...nextPositions(targetTasks),
      };
      changes.weekId = targetWeek.id;
      arrangeWeek([...targetTasks, arriving], task, placeMoves, changes, renumbered);
    } else if ((patch.assignedDate !== undefined && patch.assignedDate !== task.assignedDate) || places.length > 0) {
      await repo.lockWeekOrder(tx, week.id);
      const [first, ...rest] = placeMoves;
      const moves = [{ assignedDate: patch.assignedDate, place: first?.place }, ...rest];
      arrangeWeek(await repo.listTasks(tx, week.id), task, moves, changes, renumbered);
    }

    if (patch.status !== undefined) {
      changes.status = patch.status;
      changes.completedAt = patch.status === "done" ? new Date() : null;
      if (patch.status !== "skipped") changes.skippedReason = null;
    }
    if (patch.skippedReason !== undefined) {
      const status = patch.status ?? task.status;
      if (status !== "skipped" && patch.skippedReason) {
        throw new HttpError(422, "Only skipped tasks can have a skipped reason");
      }
      changes.skippedReason =
        patch.skippedReason === null ? null : contentValue(mode, "task.skippedReason", patch.skippedReason);
    }

    const updated = await repo.updateTask(tx, task.id, expectedVersion ?? task.version, changes);
    if (!updated) throw new VersionConflict(toTaskDto(task));
    for (const row of renumbered) {
      await repo.setTaskPositions(tx, row.id, { position: row.position, dayPosition: row.dayPosition });
    }
    return toTaskDto(updated);
  });
}

export async function deleteTask(userId: string, taskId: string, proof?: Proof) {
  await withContentAccess(userId, proof, async (tx) => {
    const found = await repo.findOwnedTask(tx, userId, taskId);
    if (!found) throw notFound("Task");
    await repo.deleteTask(tx, taskId);
  });
}

/**
 * Closes a week: copies the chosen tasks (open or skipped ones) to the bottom of next week's
 * to-do list, without a day, each linked to its original, and marks open originals skipped with
 * `skippedReason`. Choosing none is fine. Nothing gets locked; the week stays editable.
 *
 * A task that was already carried over (by an earlier close or a planning call) is never copied
 * again. Titles are copied as stored, so encrypted ones stay encrypted.
 */
export async function closeWeek(
  userId: string,
  key: WeekKey,
  input: { taskIds: string[]; skippedReason: string },
  proof?: Proof,
): Promise<CloseWeekResult> {
  assertWeekKey(key);
  const next = shiftWeek(key, 1);
  return withContentAccess(userId, proof, async (tx, mode) => {
    const result: CloseWeekResult = { nextWeek: next, carried: [], skipped: [] };
    const reason = contentValue(mode, "task.skippedReason", input.skippedReason) || null;
    const chosen = new Set(input.taskIds);
    if (chosen.size === 0) return result;

    const week = await repo.findWeek(tx, userId, key);
    const rows = week ? await repo.listTasks(tx, week.id) : [];
    const tasks = rows.filter((task) => chosen.has(task.id));
    if (tasks.length !== chosen.size) throw new HttpError(422, "Only tasks of this week can be carried over");
    if (tasks.some((task) => task.status === "done")) throw new HttpError(422, "Done tasks can't be carried over");

    const targetWeek = await repo.ensureWeek(tx, userId, next);
    await repo.lockWeekOrder(tx, targetWeek.id);
    const already = new Set(await repo.listCarriedOverSourceIds(tx, userId, [...chosen]));
    let { position, dayPosition } = await repo.nextTaskPositions(tx, targetWeek.id);

    for (const task of tasks) {
      if (already.has(task.id)) continue;
      const copy = await repo.insertTask(tx, {
        weekId: targetWeek.id,
        title: task.title,
        kind: "weekly",
        assignedDate: null,
        carriedOverFromTaskId: task.id,
        position: position++,
        dayPosition: dayPosition++,
      });
      result.carried.push(toTaskDto(copy));
      if (task.status === "open") {
        const updated = await repo.updateTask(tx, task.id, task.version, {
          status: "skipped",
          skippedReason: reason,
          completedAt: null,
        });
        if (updated) result.skipped.push(toTaskDto(updated));
      }
    }
    return result;
  });
}

/** Replaces the week's notes. Versioned separately from the direction. */
export async function setNotes(
  userId: string,
  key: WeekKey,
  notes: string,
  expectedVersion: number | undefined,
  proof?: Proof,
): Promise<WeekNotesDto> {
  assertWeekKey(key);
  return withContentAccess(userId, proof, async (tx, mode) => {
    const value = contentValue(mode, "week.notes", notes);
    const week = await repo.ensureWeek(tx, userId, key);
    // A never-written week is version 0 to the client; ensureWeek creates it at 1.
    const clientVersion = expectedVersion === 0 ? 1 : expectedVersion;
    const updated = await repo.updateWeekNotes(tx, week.id, clientVersion ?? week.notesVersion, value);
    if (!updated) throw new VersionConflict({ notes: week.notes, notesVersion: week.notesVersion });
    return { notes: updated.notes, notesVersion: updated.notesVersion };
  });
}

/** For server-rendered pages: the week, or null when the owner's notebook is encrypted. */
export async function getPlainWeek(userId: string, key: WeekKey): Promise<WeekDto | null> {
  try {
    return await getWeek(userId, key);
  } catch (error) {
    if (error instanceof HttpError && error.status === 423) return null;
    throw error;
  }
}
