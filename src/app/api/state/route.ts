import { guarded, json } from "@/lib/http";
import { readState } from "@/lib/state";

export const dynamic = "force-dynamic";

export const GET = () => guarded(async () => json(await readState()));
