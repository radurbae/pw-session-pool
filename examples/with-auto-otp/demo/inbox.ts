import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { OtpMessageRecord } from "@cf-auto-otp/sdk";
import { listen, type LocalServer, readBody, sendJson } from "./http.js";

export interface Mail {
  to: string;
  from: string;
  subject: string;
  text: string;
}

export interface Inbox extends LocalServer {
  deliver(mail: Mail): void;
}

/**
 * Stands in for a cf-auto-otp deployment, so the demo runs offline. It implements only the two
 * endpoints the example calls, and keeps mail in memory.
 */
export async function startInbox(apiKey: string): Promise<Inbox> {
  const expectedKey = sha256(apiKey);
  const messages: OtpMessageRecord[] = [];
  const now = (): number => Math.floor(Date.now() / 1_000);

  const findMessage = (to: string, since: number): OtpMessageRecord | undefined =>
    messages.find((message) => message.recipient === to && message.created_at >= since && message.consumed_at === null);

  const server = await listen(async (request, response) => {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
    if (!timingSafeEqual(sha256(token), expectedKey)) {
      sendJson(response, 401, { error: "UNAUTHORIZED", message: "Invalid API key" });
      return;
    }
    const url = new URL(request.url ?? "/", "http://inbox.invalid");

    if (request.method === "POST" && url.pathname === "/v1/aliases/generate") {
      const { prefix = "demo" } = JSON.parse((await readBody(request)) || "{}");
      const email = `${prefix}-${randomBytes(3).toString("hex")}@inbox.test`;
      sendJson(response, 200, { email, domain: "inbox.test", issued_at: now() });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/otp/wait") {
      const to = url.searchParams.get("to") ?? "";
      const since = Number(url.searchParams.get("since") ?? 0);
      const deadline = Date.now() + Number(url.searchParams.get("timeout") ?? 20) * 1_000;
      let isGone = false;
      response.once("close", () => (isGone = true));
      let message = findMessage(to, since);
      while (message === undefined && !isGone && Date.now() < deadline) {
        await sleep(50);
        message = findMessage(to, since);
      }
      if (message === undefined) {
        response.writeHead(204).end();
        return;
      }
      if (url.searchParams.get("consume") !== "false") message.consumed_at = now();
      sendJson(response, 200, { data: message });
      return;
    }
    sendJson(response, 404, { error: "NOT_FOUND", message: "No such endpoint" });
  });

  return {
    ...server,
    deliver: ({ to, from, subject, text }) => {
      const code = /\b(\d{6})\b/.exec(text)?.[1] ?? null;
      messages.push({
        id: randomUUID(),
        domain: to.split("@")[1] ?? "",
        recipient: to,
        sender: from,
        subject,
        otp_code: code,
        otp_confidence: code === null ? 0 : 0.9,
        verification_links: [],
        text_preview: text.slice(0, 200),
        matched_rule: null,
        consumed_at: null,
        created_at: now(),
        expires_at: now() + 600,
      });
    },
  };
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}
