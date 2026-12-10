import { after } from "next/server";
import { runCycle } from "@/lib/agents";
import { guarded, json } from "@/lib/http";
import { readState } from "@/lib/state";
import { tick } from "@/lib/tick";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Answers with the fresh sweep at once; the agents carry on after the response. */
export const POST = () => guarded(async () => {
  const result = await tick();
  if (result.s2_due) {
    after(() => runCycle().catch((e) => console.error("agent cycle failed:", e instanceof Error ? e.message : e)));
  }
  return json({ tick: result, state: await readState() });
});
