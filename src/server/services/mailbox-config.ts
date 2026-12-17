import { env } from "../config.js";

/**
 * Live sending is deployment-controlled. This endpoint intentionally does not mutate
 * process memory or write .env: that would make serverless instances disagree.
 */
export async function setLiveSending(enabled: boolean): Promise<{ success: boolean; allowLiveSending: boolean }> {
  void enabled;
  return { success: false, allowLiveSending: env.ALLOW_LIVE_SENDING };
}
