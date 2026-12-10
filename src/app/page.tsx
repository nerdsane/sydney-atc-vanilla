import { Console } from "@/components/console";
import { readState } from "@/lib/state";

export const dynamic = "force-dynamic";

export default async function Page() {
  // The page still opens if the database is away; the client keeps retrying.
  const initial = await readState().catch((e) => {
    console.error("initial state failed:", e instanceof Error ? e.message : e);
    return null;
  });
  return <Console initial={initial} />;
}
