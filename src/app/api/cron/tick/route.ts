import { runCycle } from "@/lib/agents";
import { guarded, json } from "@/lib/http";
import { tick } from "@/lib/tick";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Vercel Cron, every minute. Needs no secret: the claims make an extra call harmless. */
export const GET = () => guarded(async () => {
  const result = await tick();
  return json({ tick: result, agents: result.s2_due ? await runCycle() : null });
});
