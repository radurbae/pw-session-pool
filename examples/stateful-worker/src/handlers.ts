import { type JobHandlers, parseJob } from "@pw-session-pool/queue";
import { z } from "zod";

const visitPayload = z.object({ url: z.url({ protocol: /^https?$/ }) });

/**
 * One entry per job type. A page opens with the cookies and localStorage of the profile's last
 * successful run. What the handler leaves behind is encrypted and saved once it returns. If it
 * throws, the saved session stays as it was and the job is tried again.
 */
export const handlers: JobHandlers = {
  visit: async ({ page, payload, logger }) => {
    // An invalid payload fails the job at once with JOB_INVALID: no retry could fix it.
    const { url } = parseJob(visitPayload, payload);
    const response = await page.goto(url);
    if (response === null || !response.ok()) throw new Error(`The site answered with ${response?.status()}`);
    const title = await page.title();
    logger.info("Visited the site", { title });
    return { title };
  },
};
