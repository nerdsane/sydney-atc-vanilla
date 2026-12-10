import { z } from "zod";
import { agent, callsign, write } from "@/lib/http";
import { proposeClearance } from "@/lib/operations";

const body = z.object({
  callsign, agent,
  traffic: callsign.optional(),
  target_alt_ft: z.number().int().min(0).max(45000).optional(),
  heading_deg: z.number().min(0).max(360).optional(),
  speed_kt: z.number().int().min(100).max(600).optional(),
});

export const POST = (request: Request) =>
  write(request, body, ({ agent: role, ...input }) => proposeClearance({ role, ...input }, { source: "api" }));
