import { z } from "zod";
import { agent, callsign, runway, write } from "@/lib/http";
import { vacateRunway } from "@/lib/operations";

const body = z.object({ callsign, runway, agent: agent.default("TWR") });

export const POST = (request: Request) =>
  write(request, body, ({ agent: role, ...input }) => vacateRunway({ role, ...input }, { source: "api" }));
