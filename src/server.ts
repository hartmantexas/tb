import { randomBytes, timingSafeEqual } from "crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { ensureDaemon, daemonFetch } from "./daemon.js";
import { TB_DIR, ensureTBDir } from "./utils.js";

/** Bearer token every request to `tb serve` must present. Created once, 0600. */
export const SERVE_TOKEN_FILE = join(TB_DIR, "serve.token");

/** Read ~/.tb/serve.token, creating it on first use. Always kept at 0600. */
export function loadOrCreateServeToken(): string {
  ensureTBDir();
  if (existsSync(SERVE_TOKEN_FILE)) {
    chmodSync(SERVE_TOKEN_FILE, 0o600);
    const existing = readFileSync(SERVE_TOKEN_FILE, "utf-8").trim();
    if (existing) return existing;
  }
  const token = randomBytes(32).toString("hex");
  writeFileSync(SERVE_TOKEN_FILE, token + "\n", { mode: 0o600 });
  chmodSync(SERVE_TOKEN_FILE, 0o600);
  return token;
}

/** Constant-time check of an `Authorization: Bearer <token>` header. */
function hasValidToken(header: string | null, expected: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length).trim());
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

let activeSessionId: string | null = null;

async function getSession(
  engine?: string,
  needsScreenshot = false,
): Promise<string> {
  if (activeSessionId) return activeSessionId;

  const result = (await daemonFetch("/session/create", {
    method: "POST",
    body: { engine: engine ?? "auto", needsScreenshot },
  })) as { sessionId: string };

  activeSessionId = result.sessionId;
  return activeSessionId;
}

async function sessionCmd(
  method: string,
  params: Record<string, unknown> = {},
  engine?: string,
): Promise<unknown> {
  const needsScreenshot = method === "screenshot";
  const sessionId = await getSession(engine, needsScreenshot);

  const result = (await daemonFetch("/session/command", {
    method: "POST",
    body: { sessionId, method, params },
  })) as { result: unknown };

  return result.result;
}

export interface ServeOptions {
  /** Interface to bind. Defaults to 127.0.0.1 so only this machine can reach it. */
  host?: string;
}

export async function startServer(port = 7171, opts: ServeOptions = {}): Promise<void> {
  await ensureDaemon();

  const host = opts.host ?? "127.0.0.1";
  const token = loadOrCreateServeToken();

  const server = Bun.serve({
    port,
    hostname: host,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method;

      // No CORS header: same-machine agents are not browsers, and a browser
      // page must not be able to drive the browser through this server.
      const jsonHeaders = { "Content-Type": "application/json" };

      if (!hasValidToken(req.headers.get("authorization"), token)) {
        return Response.json(
          { error: "Unauthorized: send 'Authorization: Bearer <token>' (token in ~/.tb/serve.token)" },
          { status: 401, headers: { ...jsonHeaders, "WWW-Authenticate": "Bearer" } },
        );
      }

      try {
        let result: unknown;

        if (method === "POST" && path === "/navigate") {
          const body = (await req.json()) as { url: string; engine?: string };
          await getSession(body.engine);
          result = await sessionCmd("goto", { url: body.url }, body.engine);
        } else if (method === "POST" && path === "/screenshot") {
          const body = (await req.json()) as {
            path?: string;
            fullPage?: boolean;
            format?: string;
            quality?: number;
          };
          result = await sessionCmd("screenshot", body, "chromium");
        } else if (method === "POST" && path === "/click") {
          const body = (await req.json()) as { selector: string };
          result = await sessionCmd("click", body);
        } else if (method === "POST" && path === "/type") {
          const body = (await req.json()) as {
            selector: string;
            text: string;
          };
          result = await sessionCmd("type", body);
        } else if (method === "POST" && path === "/eval") {
          const body = (await req.json()) as { expression: string };
          result = await sessionCmd("evaluate", body);
        } else if (method === "GET" && path === "/content") {
          result = { html: await sessionCmd("content") };
        } else if (method === "GET" && path === "/text") {
          result = { text: await sessionCmd("text") };
        } else if (method === "GET" && path === "/title") {
          result = { title: await sessionCmd("title") };
        } else if (method === "GET" && path === "/url") {
          result = { url: await sessionCmd("url") };
        } else if (method === "GET" && path === "/cookies") {
          result = { cookies: await sessionCmd("cookies") };
        } else if (method === "GET" && path === "/status") {
          result = await daemonFetch("/status");
        } else if (method === "POST" && path === "/session") {
          const body = (await req.json()) as {
            engine?: string;
            url?: string;
          };
          const s = (await daemonFetch("/session/create", {
            method: "POST",
            body,
          })) as { sessionId: string };
          activeSessionId = s.sessionId;
          result = s;
        } else {
          return Response.json(
            { error: "Not found" },
            { status: 404, headers: jsonHeaders },
          );
        }

        return Response.json(result, { headers: jsonHeaders });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return Response.json(
          { error: message },
          { status: 500, headers: jsonHeaders },
        );
      }
    },
  });

  console.log(`tb HTTP API running on http://${host === "127.0.0.1" ? "localhost" : host}:${port}`);
  console.log(`Auth: every request needs 'Authorization: Bearer <token>'. Token file: ${SERVE_TOKEN_FILE}`);
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    console.log(`WARNING: bound to ${host}; anything that can reach this address can drive your browser with the token.`);
  }
  console.log(`\nEndpoints:`);
  console.log(`  POST /navigate     { url }              → Navigate`);
  console.log(`  POST /screenshot   { path?, fullPage? } → Screenshot`);
  console.log(`  POST /click        { selector }         → Click`);
  console.log(`  POST /type         { selector, text }   → Type`);
  console.log(`  POST /eval         { expression }       → Eval JS`);
  console.log(`  GET  /content                           → Page HTML`);
  console.log(`  GET  /text                              → Page text`);
  console.log(`  GET  /title                             → Page title`);
  console.log(`  GET  /url                               → Current URL`);
  console.log(`  GET  /cookies                           → Cookies`);
  console.log(`  GET  /status                            → Daemon status`);
}
