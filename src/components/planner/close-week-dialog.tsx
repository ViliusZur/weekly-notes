"use client";

import { useState } from "react";
import { ArrowRightToLine } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { TaskDto, WeekDto } from "@/lib/api-types";
import { formatDayLabel } from "@/lib/weeks";
import type { WeekActions } from "./use-week";

/** Tasks closing the week can carry over: unfinished ones without a carried-over copy yet. */
export function carryOverCandidates(week: Pick<WeekDto, "tasks" | "carriedOverTaskIds">) {
  const carried = new Set(week.carriedOverTaskIds);
  return week.tasks
    .filter((task) => task.status !== "done" && !task.id.startsWith("temp-") && !carried.has(task.id))
    .sort((a, b) => Number(b.status === "open") - Number(a.status === "open") || a.position - b.position);
}

/** Open tasks are picked by default; skipped ones are offered but left out unless chosen. */
function defaultSelection(tasks: TaskDto[]) {
  return new Set(tasks.filter((task) => task.status === "open").map((task) => task.id));
}

/**
 * "Close week": pick which unfinished tasks to carry over to next week. Closing locks nothing;
 * it only copies the chosen tasks to next week and marks the open originals skipped.
 */
export function CloseWeekButton({ week, actions }: { week: WeekDto; actions: WeekActions }) {
  const [open, setOpen] = useState(false);
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  function openDialog() {
    const candidates = carryOverCandidates(week);
    setTasks(candidates);
    setSelected(defaultSelection(candidates));
    setOpen(true);
  }

  function toggle(taskId: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }

  function confirm() {
    const ids = tasks.filter((task) => selected.has(task.id)).map((task) => task.id);
    actions.closeWeek(ids).then(
      () => setOpen(false),
      () => {}, // The error toast is shown by the mutation; keep the dialog open.
    );
  }

  const count = selected.size;
  const next = actions.nextWeek.isoWeek;

  return (
    <>
      <Button variant="outline" size="sm" className="rounded-full" onClick={openDialog}>
        <ArrowRightToLine />
        <span className="max-sm:sr-only">Close week</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Close week {week.isoWeek}</DialogTitle>
            <DialogDescription>
              {tasks.length === 0
                ? "Nothing left to carry over. This week stays editable."
                : `Pick what to carry over to week ${next}. Carried tasks are marked skipped here; the week stays editable.`}
            </DialogDescription>
          </DialogHeader>

          {tasks.length > 0 && (
            <div className="flex min-h-0 flex-col gap-2">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">
                  {count} of {tasks.length} selected
                </span>
                <div className="flex gap-1">
                  <Button variant="ghost" size="sm" onClick={() => setSelected(new Set(tasks.map((t) => t.id)))}>
                    All
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
                    None
                  </Button>
                </div>
              </div>
              <ul className="-mx-1 max-h-[50dvh] divide-y overflow-y-auto rounded-xl border">
                {tasks.map((task) => (
                  <li key={task.id}>
                    <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm">
                      <Checkbox
                        checked={selected.has(task.id)}
                        onCheckedChange={(checked) => toggle(task.id, checked === true)}
                      />
                      <span className={cn("min-w-0 flex-1 truncate", task.status === "skipped" && "text-muted-foreground")}>
                        {task.title}
                      </span>
                      {task.status === "skipped" && <span className="shrink-0 text-xs text-muted-foreground">Skipped</span>}
                      {task.assignedDate && (
                        <span className="shrink-0 text-xs text-muted-foreground">{formatDayLabel(task.assignedDate)}</span>
                      )}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={actions.closePending} onClick={confirm}>
              {count === 0 ? "Close week" : `Carry ${count} over`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
