import "server-only";
import { z } from "zod";
import { query } from "./db";
import type { OperationResult } from "./operations";

export const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export const callsign = z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,10}$/, "must be 2 to 10 letters or digits");
export const runway = z.enum(["34L", "07", "07/25", "25"]).transform((r) => (r === "34L" ? "34L" : "07") as "34L" | "07");
export const agent = z.enum(["APP", "TWR", "DEP", "FLOW"]);

/** Runs a handler, turning failures into a plain 500 without leaking details. */
export async function guarded(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (e) {
    console.error("request failed:", e instanceof Error ? e.message : e);
    return json({ error: "Something went wrong on our side. Try again shortly." }, 500);
  }
}

/**
 * The write routes are open to anyone, and each call adds an audit row for
 * good. They answer to System 0 exactly as the agents do; this cap keeps one
 * caller from flooding the public log.
 */
const API_WRITES_PER_MINUTE = 30;

export function write<S extends z.ZodType>(request: Request, schema: S, run: (input: z.output<S>) => Promise<OperationResult>) {
  return guarded(async () => {
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return json({ error: "Invalid request", issues: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`) }, 400);
    }
    const [live, [recent]] = await Promise.all([
      query(
        `SELECT 1 FROM sector_state s WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(s.flights || s.surface) f WHERE f->>'callsign' = $1)
         UNION ALL SELECT 1 FROM flight_handoffs WHERE callsign = $1 AND phase <> 'completed' LIMIT 1`,
        [(parsed.data as { callsign: string }).callsign]),
      query<{ n: number }>("SELECT count(*) AS n FROM (SELECT source, created_at FROM agent_events ORDER BY id DESC LIMIT 200) e WHERE source = 'api' AND created_at > now() - interval '1 minute'"),
    ]);
    if (recent!.n >= API_WRITES_PER_MINUTE) return json({ error: "Too many requests in the last minute" }, 429);
    if (!live.length) return json({ outcome: "refused", reason: "callsign is not in Sydney's live traffic" }, 409);
    const result = await run(parsed.data);
    return json(result, result.outcome === "approved" ? 200 : 409);
  });
}
