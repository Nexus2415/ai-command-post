// ARN-176: typed facade over the single server reader used by Vercel.
import type { Card } from "./review-lifecycle.ts";
import type { AgentKey } from "./config.ts";
import { readReviewCard as runtimeRead } from "../api/_lib/review-runtime.js";

export interface ReviewBinding {
  taskId: string; repo: string; pr: number; implementer: string; assigned?: string;
  ownerHeld: boolean;
}
export async function readReviewCard(binding: ReviewBinding, token: string, logins: Map<string,AgentKey>,
  eligible: readonly string[], f: typeof fetch=fetch, now:()=>number=Date.now): Promise<Card> {
  return await runtimeRead(binding, token, logins, eligible, f, now) as Card;
}
