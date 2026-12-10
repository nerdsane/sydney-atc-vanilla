import { z } from "zod";
import { agent, callsign, runway, write } from "@/lib/http";
import { moveHandoff } from "@/lib/operations";

const body = z.object({
  callsign, agent,
  action: z.enum(["accept", "handoff_to_tower", "handoff_to_departure", "complete"]),
  runway: runway.optional(),
  target_alt_ft: z.number().int().min(0).max(45000).optional(),
});

export const POST = (request: Request) =>
  write(request, body, ({ agent: role, ...input }) => moveHandoff({ role, ...input }, { source: "api" }));
