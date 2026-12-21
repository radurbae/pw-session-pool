import { once } from "node:events";
import net from "node:net";
import { onTestFinished } from "vitest";

export interface RedisGate {
  url: string;
  /** Drops every connection and refuses new ones, like a Redis that crashed. */
  cut(): Promise<void>;
  restore(): Promise<void>;
}

/** A TCP relay in front of the test Redis, so a test can cause an outage without stopping it. */
export async function startRedisGate(redisUrl: string): Promise<RedisGate> {
  const target = new URL(redisUrl);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 6379), target.hostname);
    for (const [socket, peer] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(socket);
      socket.pipe(peer);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        peer.destroy();
      });
    }
  });

  const listen = async (port: number): Promise<number> => {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected a TCP address");
    return address.port;
  };
  const cut = async (): Promise<void> => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  };

  const port = await listen(0);
  onTestFinished(cut);
  const url = new URL(redisUrl);
  url.host = `127.0.0.1:${port}`;
  return { url: url.href, cut, restore: async () => void (await listen(port)) };
}
