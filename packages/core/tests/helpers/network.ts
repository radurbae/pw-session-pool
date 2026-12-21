import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { onTestFinished } from "vitest";

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP address");
  return address.port;
}

function closeAfterTest(server: net.Server, sockets: Set<net.Socket>): void {
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    if (!server.listening) return;
    server.close();
    await once(server, "close");
  });
}

function trackSockets(server: net.Server): Set<net.Socket> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  });
  return sockets;
}

export interface TestServer {
  port: number;
  url: string;
}

export async function startSite(
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<TestServer> {
  const server = http.createServer(handler);
  const sockets = trackSockets(server);
  const port = await listen(server);
  closeAfterTest(server, sockets);
  return { port, url: `http://127.0.0.1:${port}` };
}

export interface TestProxy extends TestServer {
  /** Requests that passed authentication, as `METHOD target`. */
  readonly forwarded: string[];
  stop(): Promise<void>;
}

/** Forward proxy with absolute-form requests, CONNECT tunnels and optional Basic auth. */
export async function startHttpProxy(credentials?: { username: string; password: string }): Promise<TestProxy> {
  const forwarded: string[] = [];
  const expected =
    credentials && `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
  const isAllowed = (request: http.IncomingMessage) =>
    expected === undefined || request.headers["proxy-authorization"] === expected;

  const server = http.createServer((request, response) => {
    if (!isAllowed(request)) {
      response.writeHead(407, { "proxy-authenticate": 'Basic realm="test"' }).end("proxy login required");
      return;
    }
    forwarded.push(`${request.method} ${request.url}`);
    const { "proxy-authorization": _auth, "proxy-connection": _connection, ...headers } = request.headers;
    const upstream = http.request(
      request.url ?? "",
      { method: request.method, headers: { ...headers, "x-via-proxy": "1" } },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("error", () => response.writeHead(502).end());
    request.pipe(upstream);
  });
  server.on("connect", (request: http.IncomingMessage, client: net.Socket) => {
    if (!isAllowed(request)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
      return;
    }
    forwarded.push(`CONNECT ${request.url}`);
    const target = new URL(`tcp://${request.url}`);
    pipeTo(client, target.hostname, Number(target.port), () => client.write("HTTP/1.1 200 OK\r\n\r\n"));
  });

  const sockets = trackSockets(server);
  const port = await listen(server);
  closeAfterTest(server, sockets);
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    forwarded,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    },
  };
}

/** Minimal RFC 1928 server: no authentication, CONNECT only, IPv4 and hostname targets. */
export async function startSocks5Proxy(): Promise<{ port: number; targets: string[] }> {
  const targets: string[] = [];
  const server = net.createServer((client) => {
    client.once("data", () => {
      client.write(Buffer.from([0x05, 0x00]));
      client.once("data", (request: Buffer) => {
        const isHostname = request.readUInt8(3) === 0x03;
        const nameLength = isHostname ? request.readUInt8(4) : 0;
        const host = isHostname
          ? request.subarray(5, 5 + nameLength).toString("utf8")
          : [...request.subarray(4, 8)].join(".");
        const port = request.readUInt16BE(isHostname ? 5 + nameLength : 8);
        targets.push(`${host}:${port}`);
        pipeTo(client, host, port, () => client.write(Buffer.from([0x05, 0, 0, 0x01, 0, 0, 0, 0, 0, 0])));
      });
    });
  });
  const sockets = trackSockets(server);
  const port = await listen(server);
  closeAfterTest(server, sockets);
  return { port, targets };
}

/** Accepts connections and never answers, like a proxy whose upstream hangs. */
export async function startSilentServer(): Promise<{ port: number; sockets: ReadonlySet<net.Socket> }> {
  const server = net.createServer((socket) => socket.resume());
  const sockets = trackSockets(server);
  const port = await listen(server);
  closeAfterTest(server, sockets);
  return { port, sockets };
}

/** A port that was free a moment ago, so connecting to it is refused. */
export async function unusedPort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  server.close();
  await once(server, "close");
  return port;
}

function pipeTo(client: net.Socket, host: string, port: number, onConnected: () => void): void {
  const upstream = net.connect(port, host, () => {
    onConnected();
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
  client.on("close", () => upstream.destroy());
}
