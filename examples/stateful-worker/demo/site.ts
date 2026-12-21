import { once } from "node:events";
import { createServer } from "node:http";

/** A site that counts a visitor's visits in a cookie. Whoever loses the cookie starts at 1 again. */
export async function startCountingSite(): Promise<{ url: string; close(): void }> {
  const server = createServer((request, response) => {
    const visits = Number(/visits=(\d+)/.exec(request.headers.cookie ?? "")?.[1] ?? 0) + 1;
    response.setHeader("content-type", "text/html");
    response.setHeader("set-cookie", `visits=${visits}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`);
    response.end(`<title>visit ${visits}</title>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
