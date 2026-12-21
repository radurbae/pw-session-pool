import { randomBytes, randomInt } from "node:crypto";
import type { ServerResponse } from "node:http";
import { listen, type LocalServer, readBody } from "./http.js";
import type { Mail } from "./inbox.js";

export interface Shop extends LocalServer {
  /** Codes sent by e-mail so far. */
  readonly codesSent: number;
  /** Ends every session, as a site does when it rotates its keys or logs everybody out. */
  signOutEverybody(): void;
}

/** A shop whose customers sign in with a one-time code sent by e-mail. */
export async function startShop(sendMail: (mail: Mail) => void): Promise<Shop> {
  const codes = new Map<string, string>();
  const sessions = new Map<string, string>();
  let codesSent = 0;

  const server = await listen(async (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://shop.invalid");
    const sessionId = /(?:^|; )sid=(\w+)/.exec(request.headers.cookie ?? "")?.[1];
    const customer = sessionId === undefined ? undefined : sessions.get(sessionId);

    if (pathname === "/account") {
      if (customer === undefined) return redirect(response, "/login");
      return page(response, "Your account", `<p>Balance: <span data-testid="balance">42.00</span></p>`);
    }
    if (pathname === "/login" && request.method === "GET") {
      return page(
        response,
        "Sign in",
        `<form method="post" action="/login">
          <label>E-mail <input type="email" name="email" required></label>
          <button>Send code</button>
        </form>`,
      );
    }
    const form = new URLSearchParams(await readBody(request));
    const email = form.get("email") ?? "";
    if (pathname === "/login" && request.method === "POST") {
      const code = String(randomInt(100_000, 1_000_000));
      codes.set(email, code);
      codesSent += 1;
      sendMail({ to: email, from: "no-reply@shop.test", subject: "Your sign-in code", text: `Your code is ${code}.` });
      return page(
        response,
        "Check your e-mail",
        `<form method="post" action="/verify">
          <input type="hidden" name="email" value="${escapeHtml(email)}">
          <label>Code <input name="code" autocomplete="one-time-code" required></label>
          <button>Sign in</button>
        </form>`,
      );
    }
    if (pathname === "/verify" && request.method === "POST") {
      if (!codes.has(email) || codes.get(email) !== form.get("code")) return page(response, "Wrong code", "", 401);
      codes.delete(email);
      const newSessionId = randomBytes(16).toString("hex");
      sessions.set(newSessionId, email);
      response.setHeader("set-cookie", `sid=${newSessionId}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`);
      return redirect(response, "/account");
    }
    return page(response, "Not found", "", 404);
  });

  return {
    ...server,
    get codesSent() {
      return codesSent;
    },
    signOutEverybody: () => sessions.clear(),
  };
}

function page(response: ServerResponse, title: string, body: string, status = 200): void {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><title>${title}</title><h1>${title}</h1>${body}`);
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, { location }).end();
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}
