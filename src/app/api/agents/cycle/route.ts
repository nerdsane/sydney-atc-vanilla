import { guarded, json } from "@/lib/http";
import { cycleNow } from "@/lib/tick";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = () => guarded(async () => {
  const agents = await cycleNow();
  return agents ? json({ ran: true, agents }) : json({ ran: false, reason: "the agents ran less than 40 seconds ago" }, 429);
});
