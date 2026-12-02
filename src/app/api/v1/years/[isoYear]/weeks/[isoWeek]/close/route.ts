import { z } from "zod";
import { json, parseJson, requireUser, route, unlockProof } from "@/server/http";
import { closeWeek } from "@/server/modules/planner/service";
import { skippedReason, weekKeyFromParams } from "@/server/validation";

const postSchema = z.object({
  /** Tasks to carry over to next week; empty closes the week without carrying anything. */
  taskIds: z.array(z.uuid()).max(500),
  /** Reason the open originals are skipped with (encrypted for encrypted notebooks). */
  skippedReason,
});

export const POST = route<RouteContext<"/api/v1/years/[isoYear]/weeks/[isoWeek]/close">>(
  async (request, context) => {
    const user = await requireUser();
    const key = weekKeyFromParams(await context.params);
    const input = await parseJson(request, postSchema);
    return json(await closeWeek(user.id, key, input, unlockProof(request)));
  },
);
