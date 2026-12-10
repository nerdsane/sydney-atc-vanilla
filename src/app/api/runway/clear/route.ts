import { z } from "zod";
import { agent, callsign, runway, write } from "@/lib/http";
import { clearRunway } from "@/lib/operations";

const body = z.object({ callsign, runway, operation: z.enum(["landing", "takeoff"]).default("landing"), agent: agent.default("TWR") });

export const POST = (request: Request) =>
  write(request, body, ({ agent: role, ...input }) => clearRunway({ role, ...input }, { source: "api" }));
