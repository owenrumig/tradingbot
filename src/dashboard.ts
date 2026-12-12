import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { Portfolio } from "./portfolio.js";

/**
 * Local dashboard: serves dashboard/index.html and a JSON API built from the bot's
 * data files. It never calls any external API and listens on 127.0.0.1 only.
 * Starts automatically with `npm start`; `npm run dashboard` runs it on its own.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(here, "..", "dashboard", "index.html");

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Last `bytes` of a file, split into complete lines. */
function tailLines(file: string, bytes: number): string[] {
  if (!fs.existsSync(file)) return [];
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    if (start > 0) lines.shift(); // first line is probably partial
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

function parseLines<T>(lines: string[]): T[] {
  const out: T[] = [];
  for (const l of lines) {
    try { out.push(JSON.parse(l) as T); } catch { /* skip partial line */ }
  }
  return out;
}

/** Keep at most `max` points, always including the first and last. */
function downsample<T>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs;
  const step = (xs.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => xs[Math.round(i * step)]);
}

function apiData() {
  const state = Portfolio.readState();
  const snapshot = readJson<Record<string, unknown>>(config.snapshotFile);
  const equity = parseLines<{ time: string; equitySol: number; solUsd: number }>(
    fs.existsSync(config.equityFile) ? fs.readFileSync(config.equityFile, "utf8").split("\n").filter(Boolean) : [],
  );
  const logs = parseLines<{ type: string; time: string; msg: string }>(tailLines(config.journalFile, 200_000))
    .filter((e) => e.type === "log")
    .slice(-200);
  return {
    serverTime: new Date().toISOString(),
    snapshot,
    account: state && {
      startingSol: state.startingSol, startingUsd: state.startingUsd, startedAt: state.startedAt,
      solBalance: state.solBalance, trades: state.trades,
    },
    equity: downsample(equity, 1500),
    logs,
  };
}

export function startDashboard(port: number): http.Server {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/api/data") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(apiData()));
      } else if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(fs.readFileSync(PAGE));
      } else {
        res.writeHead(404).end("not found");
      }
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" }).end(String(err));
    }
  });
  server.on("error", (err: NodeJS.ErrnoException) => {
    console.error(err.code === "EADDRINUSE"
      ? `dashboard: port ${port} is in use (is another copy running?). Set DASHBOARD_PORT to change it.`
      : `dashboard: ${err.message}`);
  });
  server.listen(port, "127.0.0.1", () => console.log(`dashboard: http://localhost:${port}`));
  return server;
}

// `npm run dashboard`: run the dashboard on its own, reading data written by a running bot.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startDashboard(config.dashboardPort || 8787);
}
