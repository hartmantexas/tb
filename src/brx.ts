/**
 * brx: the Ri browser as a tb engine. tb starts one `ri serve --effects` on the
 * brx store and keeps one Ri session per tb session. Every command goes through
 * the HTTP API (POST /api/<fn>?session=S with a JSON argument array), so no CDP
 * is involved. Commands brx cannot do say so with the engine name.
 *
 *   RI path:  $TB_RI, else `ri` on PATH (must be the Ri compiler, not Ruby's ri)
 *   store:    $TB_BRX_STORE (the directory of proj/browser/store)
 */
import { spawn, type ChildProcess } from "child_process";
import { existsSync, statSync, writeFileSync } from "fs";
import { resolve } from "path";
import { spawnSync } from "child_process";

export const BRX_ENGINE = "brx";

let server: { proc: ChildProcess; port: number; stderr: string } | null = null;
let starting: Promise<number> | null = null;

export function brxRiPath(): string {
  return process.env.TB_RI || "ri";
}

export function brxStorePath(): string | null {
  const s = process.env.TB_BRX_STORE;
  return s && existsSync(s) ? s : null;
}

/** The repo root that holds proj/browser (the store is <root>/proj/browser/store). */
export function brxRepoRoot(): string {
  return resolve(brxStorePath() ?? "", "..", "..", "..");
}

export function brxUnsupported(method: string): string {
  return `The ${BRX_ENGINE} engine does not support '${method}'. brx covers: open/goto, title, elements, tap N, type N TEXT, screenshot, extract.`;
}

/** Start `ri serve` once; later calls reuse it. */
export async function brxEnsureServer(): Promise<number> {
  if (server && server.proc.exitCode === null) return server.port;
  if (starting) return starting;
  starting = (async () => {
    const store = brxStorePath();
    if (!store) {
      throw new Error(
        "brx store not found. Set TB_BRX_STORE to the directory of proj/browser/store (in riw).",
      );
    }
    // --port 0: the OS picks the port, and ri serve prints it on stderr as {"serve":"http://HOST:PORT",...}
    const proc = spawn(brxRiPath(), ["serve", "--port", "0", "--effects"], {
      stdio: ["ignore", "pipe", "pipe"],
      // brx reads proj/browser/fonts relative to the repo root (store is <root>/proj/browser/store)
      cwd: resolve(store, "..", "..", ".."),
      env: { ...process.env, RIC_STORE: store },
    });
    const state = { proc, port: 0, stderr: "" };
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error(`brx: '${brxRiPath()} serve' did not report a port. stderr: ${state.stderr.slice(0, 500)}`));
      }, 10000);
      proc.stderr?.on("data", (c: Buffer) => {
        state.stderr = (state.stderr + c.toString()).slice(-2000);
        const m = state.stderr.match(/"serve":"http:\/\/[^:"]+:(\d+)"/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`brx: cannot run '${brxRiPath()}': ${err.message}`));
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`brx: '${brxRiPath()} serve' exited (${code}). stderr: ${state.stderr.slice(0, 500)}`));
      });
    });
    state.port = port;
    server = state;
    return port;
  })();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

export function brxStop(): void {
  if (server) {
    try {
      server.proc.kill("SIGTERM");
    } catch {}
    server = null;
  }
}

export interface BrxReply {
  value: number;
  text: string;
}

/** Call one brx store function. Throws on a trap; returns value and text otherwise. */
export async function brxCall(fn: string, session: string, args: unknown[]): Promise<BrxReply> {
  const port = await brxEnsureServer();
  const res = await fetch(
    `http://127.0.0.1:${port}/api/${fn}?session=${encodeURIComponent(session)}`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) },
  );
  const body = (await res.json()) as { value?: number; text?: string; error?: string; at?: string };
  if (body.error !== undefined || typeof body.value !== "number") {
    throw new Error(`brx ${fn} failed: ${body.error ?? "no value"}${body.at ? ` at ${body.at}` : ""}`);
  }
  return { value: body.value, text: body.text ?? "" };
}

/** A tb session on brx: one Ri session id, one held page. */
export class BrxSession {
  url: string | null = null;

  constructor(readonly riSession: string) {}

  async goto(url: string): Promise<{ url: string; status: number }> {
    const r = await brxCall("br_navigate", this.riSession, [null, null, url, ""]);
    if (r.value < 0) throw new Error(`brx navigate refused: ${r.text.trim()}`);
    this.url = url;
    return { url, status: r.value };
  }

  /** Numbered interactive elements, parsed from the snapshot text. */
  async elements(): Promise<Array<{ index: number; type: string; text: string; selector: string }>> {
    const r = await brxCall("br_snapshot", this.riSession, [null, null, 0, 0]);
    const out: Array<{ index: number; type: string; text: string; selector: string }> = [];
    for (const line of r.text.split("\n")) {
      const m = line.match(/^\[(\d+)\] (\w+) "(.*)" \(\d+,\d+,\d+,\d+\)$/);
      if (m) out.push({ index: Number(m[1]), type: m[2], text: m[3], selector: `brx:${m[1]}` });
    }
    return out;
  }

  async tap(index: number): Promise<{ ok: true; text: string }> {
    return this.act(`click ${index}`);
  }

  async type(index: number, text: string): Promise<{ ok: true; text: string }> {
    // `;` separates actions in br_act, so a value containing it cannot be typed as one action.
    if (/[;\n\r]/.test(text)) {
      throw new Error("brx type: text may not contain ';' or a newline (brx separates actions with ';')");
    }
    return this.act(`type ${index} ${text}`);
  }

  private async act(acts: string): Promise<{ ok: true; text: string }> {
    const r = await brxCall("br_act", this.riSession, [null, null, acts]);
    if (r.value < 0) throw new Error(`brx act refused: ${r.text.trim()}`);
    return { ok: true, text: r.text.trim() };
  }

  /**
   * Screenshot the held page as a PNG at path. With TB_BRX_EXE set, the native brx exe renders the page's HTML
   * (about 3 s and 73 MB at 1280x800); otherwise ri serve renders it in the interpreter (about 24 bytes per array
   * element, so large pages run out of memory).
   */
  async screenshot(path: string, width?: number, height?: number): Promise<{ path: string; size: number; renderer: string }> {
    const exe = process.env.TB_BRX_EXE;
    if (exe) {
      const w = width ?? 1280;
      const h = height ?? 800;
      const html = await brxCall("br_html", this.riSession, [null, null]);
      if (html.value < 0) throw new Error(`brx screenshot: no page (${html.text.trim()})`);
      const r = spawnSync(exe, ["shot", String(w), String(h)], {
        input: html.text,
        cwd: brxRepoRoot(),
        maxBuffer: 64 * 1024 * 1024,
      });
      if (r.status !== 0) throw new Error(`brx shot exe exited ${r.status}: ${String(r.stderr).trim().slice(0, 300)}`);
      writeFileSync(path, r.stdout);
      return { path, size: r.stdout.length, renderer: "native" };
    }
    const w = width ?? 320;
    const h = height ?? 240;
    const r = await brxCall("br_shot", this.riSession, [null, w, h, path, 0, 0]);
    // A negative value is a refusal; its cause is on the ri serve stderr, not in the reply text.
    if (r.value !== 0) throw new Error(`brx screenshot refused (value ${r.value}); cause is on the ri serve stderr`);
    return { path, size: statSync(path).size, renderer: "interpreter" };
  }

  /** Text of the first <title> element of the held page ('' when there is none). */
  async title(): Promise<string> {
    const r = await brxCall("br_title", this.riSession, [null, null]);
    if (r.value < 0) throw new Error(`brx title refused (value ${r.value})`);
    return r.text;
  }

  /** Evaluate a tb schema ({"key":"css selector"} or {"key":"css selector@attr"}) on the held page. */
  async extract(schema: Record<string, string>): Promise<Record<string, string | null>> {
    const r = await brxCall("br_extract", this.riSession, [null, null, JSON.stringify(schema)]);
    if (r.value < 0) throw new Error(`brx extract refused: ${r.text.trim()}`);
    return JSON.parse(r.text) as Record<string, string | null>;
  }
}
