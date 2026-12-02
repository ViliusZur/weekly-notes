"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api, ApiError, errorMessage } from "@/lib/api-client";
import type { CloseWeekResult, TaskDto, WeekDto, WeekNotesDto } from "@/lib/api-types";
import { decodeTask, decodeWeek, encodeTaskContent } from "@/lib/content-codec";
import {
  dayList,
  inWeeklyList,
  moveTask,
  nextPositions,
  PlacementError,
  weeklyList,
  type Placement,
  type TaskMove,
} from "@/lib/task-order";
import { formatMonthDay, formatWeekday, shiftWeek, weekPath, weeksBetween, type WeekKey } from "@/lib/weeks";
import { useCodec } from "@/components/encryption/encryption-gate";

/** Skipped reason given to tasks carried over when their week is closed. */
export const CARRIED_OVER_REASON = "Moved to next week";

export function weekQueryKey({ isoYear, isoWeek }: WeekKey) {
  return ["week", isoYear, isoWeek] as const;
}

function weekUrl({ isoYear, isoWeek }: WeekKey) {
  return `/api/v1/years/${isoYear}/weeks/${isoWeek}`;
}

/** The week with its content decoded. `initialWeek` comes from the server render for plain notebooks only. */
export function useWeek(key: WeekKey, initialWeek: WeekDto | null) {
  const codec = useCodec();
  return useQuery({
    queryKey: weekQueryKey(key),
    queryFn: async () => decodeWeek(codec, await api<WeekDto>(weekUrl(key))),
    initialData: initialWeek ?? undefined,
  });
}

export type TaskPatch = Partial<Pick<TaskDto, "title" | "assignedDate" | "status" | "skippedReason">> & {
  /** Drop the task at a spot in one of its lists. */
  place?: Placement;
};

/** The week's tasks after a move, as the server will arrange them. */
function arrange(tasks: TaskDto[], taskId: string, move: TaskMove) {
  if (move.assignedDate === undefined && !move.place) return tasks;
  try {
    return moveTask(tasks, taskId, move);
  } catch (error) {
    // The server refuses it too; keep the cache as it is.
    if (error instanceof PlacementError) return tasks;
    throw error;
  }
}

/** The week's tasks once `task` arrives: at the bottom of its lists, then at each spot in `places`. */
function arrive(tasks: TaskDto[], task: TaskDto, assignedDate: string | null, places: Placement[]) {
  const others = tasks.filter((t) => t.id !== task.id);
  let result = [...others, { ...task, assignedDate, ...nextPositions(others) }];
  for (const place of places) result = arrange(result, task.id, { place });
  return result;
}

/** Spots that put `task` back where it is now in each of its lists. */
function spotsOf(tasks: TaskDto[], task: TaskDto): Placement[] {
  const after = (list: TaskDto[]) => list[list.findIndex((t) => t.id === task.id) + 1]?.id ?? null;
  const places: Placement[] = [];
  if (inWeeklyList(task)) places.push({ list: "weekly", before: after(weeklyList(tasks)) });
  if (task.assignedDate) places.push({ list: "day", before: after(dayList(tasks, task.assignedDate)) });
  return places;
}

type Relocation = {
  task: TaskDto;
  from: WeekKey;
  to: WeekKey;
  assignedDate: string | null;
  places: Placement[];
  /** Where the task sat in `from`, to offer an Undo that puts it back; none for the undo itself. */
  back?: Placement[];
};

/**
 * Every write to a week runs in one mutation scope, so writes reach the server in order
 * and each one reads the latest version (for `If-Match`) from the cache when it runs.
 * The cache holds plain text; content is encoded (encrypted) on the way out and decoded on the way back.
 */
export function useWeekActions(key: WeekKey) {
  const queryClient = useQueryClient();
  const codec = useCodec();
  const router = useRouter();
  const queryKey = weekQueryKey(key);
  const scope = { id: `week-${key.isoYear}-${key.isoWeek}` };

  const current = () => queryClient.getQueryData<WeekDto>(queryKey);
  const setWeek = (update: (week: WeekDto) => WeekDto) =>
    queryClient.setQueryData<WeekDto>(queryKey, (week) => (week ? update(week) : week));
  const replaceTask = (task: TaskDto) =>
    setWeek((week) => ({ ...week, tasks: week.tasks.map((t) => (t.id === task.id ? task : t)) }));

  const handleError = (error: unknown) => {
    if (error instanceof ApiError && error.isConflict) {
      toast.info("This changed somewhere else, so we refreshed it.");
    } else {
      toast.error(errorMessage(error));
    }
    void queryClient.invalidateQueries({ queryKey });
  };

  const createTask = useMutation({
    scope,
    mutationFn: async ({ input }: { input: { title: string; assignedDate: string | null }; tempId: string }) => {
      const body = await encodeTaskContent(codec, input);
      return decodeTask(codec, await api<TaskDto>(`${weekUrl(key)}/tasks`, { method: "POST", body }));
    },
    onMutate: async ({ input, tempId }) => {
      await queryClient.cancelQueries({ queryKey });
      setWeek((week) => ({
        ...week,
        tasks: [
          ...week.tasks,
          {
            id: tempId,
            title: input.title,
            kind: input.assignedDate ? "ad_hoc" : "weekly",
            assignedDate: input.assignedDate,
            status: "open",
            skippedReason: null,
            ...nextPositions(week.tasks),
            version: 0,
            callId: null,
            carriedOverFromTaskId: null,
          },
        ],
      }));
    },
    onSuccess: (task, { tempId }) =>
      setWeek((week) => ({
        ...week,
        version: Math.max(week.version, 1),
        tasks: week.tasks.map((t) => (t.id === tempId ? task : t)),
      })),
    onError: (error, { tempId }) => {
      setWeek((week) => ({ ...week, tasks: week.tasks.filter((t) => t.id !== tempId) }));
      handleError(error);
    },
  });

  const updateTask = useMutation({
    scope,
    mutationFn: async ({ taskId, patch }: { taskId: string; patch: TaskPatch }) => {
      const body = await encodeTaskContent(codec, patch);
      const version = current()?.tasks.find((t) => t.id === taskId)?.version;
      return decodeTask(codec, await api<TaskDto>(`/api/v1/tasks/${taskId}`, { method: "PATCH", body, version }));
    },
    onMutate: async ({ taskId, patch }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = current()?.tasks.find((t) => t.id === taskId);
      const { place, ...fields } = patch;
      setWeek((week) => ({
        ...week,
        tasks: arrange(week.tasks, taskId, { assignedDate: fields.assignedDate, place }).map((t) =>
          t.id === taskId ? { ...t, ...fields, version: t.version } : t,
        ),
      }));
      return { previous };
    },
    onSuccess: replaceTask,
    onError: (error, _variables, context) => {
      if (context?.previous) replaceTask(context.previous);
      // Refetching also undoes the renumbering of the other tasks in its lists.
      handleError(error);
    },
  });

  const deleteTask = useMutation({
    scope,
    mutationFn: (taskId: string) => api<void>(`/api/v1/tasks/${taskId}`, { method: "DELETE" }),
    onMutate: async (taskId) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = current()?.tasks;
      setWeek((week) => ({ ...week, tasks: week.tasks.filter((t) => t.id !== taskId) }));
      return { previous };
    },
    onError: (error, _taskId, context) => {
      if (context?.previous) setWeek((week) => ({ ...week, tasks: context.previous! }));
      handleError(error);
    },
  });

  const setDirection = useMutation({
    scope,
    mutationFn: async (direction: string) => {
      const bigPictureDirection = await codec.encode("week.direction", direction);
      const week = await api<WeekDto>(weekUrl(key), {
        method: "PUT",
        body: { bigPictureDirection },
        version: current()?.version,
      });
      return { bigPictureDirection: await codec.decode("week.direction", week.bigPictureDirection), version: week.version };
    },
    onSuccess: (saved) => setWeek((cached) => ({ ...cached, ...saved })),
    onError: handleError,
  });

  const setNotes = useMutation({
    scope,
    mutationFn: async (text: string) => {
      const notes = await codec.encode("week.notes", text);
      const saved = await api<WeekNotesDto>(`${weekUrl(key)}/notes`, {
        method: "PUT",
        body: { notes },
        version: current()?.notesVersion,
      });
      return { notes: await codec.decode("week.notes", saved.notes), notesVersion: saved.notesVersion };
    },
    onSuccess: (saved) => setWeek((week) => ({ ...week, ...saved, version: Math.max(week.version, 1) })),
    onError: (error) => {
      if (error instanceof ApiError && error.isConflict) {
        // The draft stays in the editor; the next save writes it over the newer version.
        toast.info("These notes changed on another device. Your text is kept and saves over it.");
        void queryClient.invalidateQueries({ queryKey });
      } else {
        handleError(error);
      }
    },
  });

  // Moving a task to another week takes it out of one week's cache and into the other's.
  const relocate = useMutation({
    scope,
    mutationFn: async ({ task, from, to, assignedDate, places }: Relocation) => {
      const version = queryClient.getQueryData<WeekDto>(weekQueryKey(from))?.tasks.find((t) => t.id === task.id)?.version;
      const body = { week: to, assignedDate, ...(places.length > 0 && { place: places }) };
      return decodeTask(
        codec,
        await api<TaskDto>(`/api/v1/tasks/${task.id}`, { method: "PATCH", body, version: version ?? task.version }),
      );
    },
    onMutate: async ({ task, from, to, assignedDate, places }) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: weekQueryKey(from) }),
        queryClient.cancelQueries({ queryKey: weekQueryKey(to) }),
      ]);
      queryClient.setQueryData<WeekDto>(weekQueryKey(from), (week) =>
        week ? { ...week, tasks: week.tasks.filter((t) => t.id !== task.id) } : week,
      );
      queryClient.setQueryData<WeekDto>(weekQueryKey(to), (week) =>
        week ? { ...week, tasks: arrive(week.tasks, task, assignedDate, places) } : week,
      );
    },
    onSuccess: (moved, { task, from, to, assignedDate, back }) => {
      queryClient.setQueryData<WeekDto>(weekQueryKey(to), (week) =>
        week ? { ...week, tasks: week.tasks.map((t) => (t.id === moved.id ? moved : t)) } : week,
      );
      if (!back) return;
      const shift = weeksBetween(from, to);
      const where = shift === 1 ? "next week" : shift === -1 ? "last week" : "another week";
      const day = assignedDate ? ` (${formatWeekday(assignedDate)} ${formatMonthDay(assignedDate)})` : "";
      toast.success(`Moved to ${where}${day}`, {
        duration: 8000,
        action: {
          label: "Undo",
          onClick: () =>
            relocate.mutate({ task: moved, from: to, to: from, assignedDate: task.assignedDate, places: back }),
        },
        cancel: { label: "Open week", onClick: () => router.push(weekPath(to)) },
      });
    },
    onError: (error, { from, to }) => {
      void queryClient.invalidateQueries({ queryKey: weekQueryKey(from) });
      void queryClient.invalidateQueries({ queryKey: weekQueryKey(to) });
      if (error instanceof ApiError && error.isConflict) {
        toast.info("This changed somewhere else, so we refreshed it.");
      } else {
        toast.error(errorMessage(error));
      }
    },
    // Other tasks in the target week may have been renumbered, and the week may be new.
    onSettled: (_moved, _error, { to }) => queryClient.invalidateQueries({ queryKey: weekQueryKey(to) }),
  });

  /** Moves a task to another week, on `assignedDate` (a day of that week) or none, with an Undo. */
  function moveToWeek(task: TaskDto, to: WeekKey, assignedDate: string | null) {
    const back = spotsOf(current()?.tasks ?? [], task);
    relocate.mutate({ task, from: key, to, assignedDate, places: [], back });
  }

  // Closing carries the chosen tasks to next week and marks the open ones here skipped.
  const closeWeek = useMutation({
    scope,
    mutationFn: async (taskIds: string[]) => {
      const skippedReason = await codec.encode("task.skippedReason", CARRIED_OVER_REASON);
      const result = await api<CloseWeekResult>(`${weekUrl(key)}/close`, {
        method: "POST",
        body: { taskIds, skippedReason },
      });
      return { ...result, skipped: await Promise.all(result.skipped.map((task) => decodeTask(codec, task))) };
    },
    onSuccess: ({ nextWeek, carried, skipped }) => {
      const byId = new Map(skipped.map((task) => [task.id, task]));
      setWeek((week) => ({
        ...week,
        tasks: week.tasks.map((t) => byId.get(t.id) ?? t),
        carriedOverTaskIds: [...week.carriedOverTaskIds, ...carried.flatMap((t) => t.carriedOverFromTaskId ?? [])],
      }));
      void queryClient.invalidateQueries({ queryKey: weekQueryKey(nextWeek) });
      const count = carried.length;
      const message =
        count === 0 ? "Week closed" : `Carried ${count} task${count === 1 ? "" : "s"} over to week ${nextWeek.isoWeek}`;
      toast.success(message, {
        duration: 8000,
        action: { label: `Open week ${nextWeek.isoWeek}`, onClick: () => router.push(weekPath(nextWeek)) },
      });
    },
    onError: handleError,
  });

  const undoCallImport = useMutation({
    mutationFn: (callId: string) => api(`/api/v1/calls/${callId}/plan-import`, { method: "DELETE" }),
    onSuccess: () => {
      toast.success("Removed everything the call added.");
      void queryClient.invalidateQueries({ queryKey });
      void queryClient.invalidateQueries({ queryKey: ["calls"] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  return {
    createTask: (input: { title: string; assignedDate: string | null }) =>
      createTask.mutate({ input, tempId: `temp-${crypto.randomUUID()}` }),
    updateTask: (taskId: string, patch: TaskPatch) => updateTask.mutate({ taskId, patch }),
    deleteTask: (taskId: string) => deleteTask.mutate(taskId),
    moveToWeek,
    /** Carries the chosen tasks over to next week; resolves once it is done. */
    closeWeek: (taskIds: string[]) => closeWeek.mutateAsync(taskIds),
    closePending: closeWeek.isPending,
    nextWeek: shiftWeek(key, 1),
    setDirection: (value: string) => setDirection.mutateAsync(value),
    setNotes: (notes: string) => setNotes.mutateAsync(notes),
    undoCallImport: (callId: string) => undoCallImport.mutate(callId),
    undoPending: undoCallImport.isPending,
  };
}

export type WeekActions = ReturnType<typeof useWeekActions>;
