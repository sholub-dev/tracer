import { and, eq } from "drizzle-orm";
import { runInTransaction, type Db } from "../db/driver.js";
import { actionReceipts } from "../db/schema.js";

// A tool call ID can change on retry. The turn, successful action position and
// request identify the intent even when the process died before its checkpoint.
export async function recordOnce<T>(db: Db, sessionId: string, options: unknown, input: unknown, apply: (tx: Db) => Promise<T>): Promise<T> {
  const id = (options as { operationId?: string } | undefined)?.operationId;
  if (!id) return runInTransaction(db, apply);
  const operation = JSON.stringify([id, input]);
  return runInTransaction(db, async tx => {
    const prior = await tx.select().from(actionReceipts)
      .where(and(eq(actionReceipts.sessionId, sessionId), eq(actionReceipts.operation, operation))).get();
    if (prior) return JSON.parse(prior.receipt) as T;
    const result = await apply(tx);
    await tx.insert(actionReceipts).values({ sessionId, operation, receipt: JSON.stringify(result) }).run();
    return result;
  });
}
