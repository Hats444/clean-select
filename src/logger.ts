import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { CS_HOME, nowIso } from "./util.ts";
import { ui } from "./ui.ts";

export type LogLevel = "error" | "warn" | "info" | "debug";
const WEIGHT: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

let terminalLevel: LogLevel = "info";
let fileLevel: LogLevel = "debug";
let ready = false;
let lastPrepare = 0;
const LOG_DIR = join(CS_HOME, "logs");

export function configureLogger(opts: { quiet?: boolean; verbose?: boolean; debug?: boolean } = {}): void {
  terminalLevel = opts.quiet ? "error" : opts.debug ? "debug" : opts.verbose ? "debug" : "info";
  fileLevel = opts.debug || opts.verbose ? "debug" : "info";
}

function logFileName(d = new Date()): string {
  return join(LOG_DIR, `${d.toISOString().slice(0, 10)}.log`);
}

async function prepare(force = false): Promise<void> {
  if (ready && !force) return;
  ready = true;
  try {
    await mkdir(LOG_DIR, { recursive: true });
    const cutoff = Date.now() - 7 * 86_400_000;
    for (const f of await readdir(LOG_DIR)) {
      if (!/^\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
      const t = new Date(`${f.slice(0, 10)}T00:00:00Z`).getTime();
      if (t < cutoff) await rm(join(LOG_DIR, f), { force: true });
    }
  } catch { /* log nunca quebra execução */ }
}

/** Log estruturado em arquivo. Terminal só recebe error/warn essenciais. */
export async function logMsg(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): Promise<void> {
  if (WEIGHT[level] <= WEIGHT[terminalLevel] && (level === "error" || level === "warn")) {
    if (level === "error") ui.error(msg);
    else ui.warn(msg);
  }
  if (WEIGHT[level] > WEIGHT[fileLevel]) return;
  try {
    if (!ready || Date.now() - lastPrepare > 3_600_000) {
      await prepare(true);
      lastPrepare = Date.now();
    }
    const extra = Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : "";
    await appendFile(logFileName(), `${nowIso()} ${level.toUpperCase()} ${msg}${extra}\n`);
  } catch { /* log nunca quebra execução */ }
}

export const logger = {
  error: (msg: string, fields?: Record<string, unknown>) => logMsg("error", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => logMsg("warn", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => logMsg("info", msg, fields),
  debug: (msg: string, fields?: Record<string, unknown>) => logMsg("debug", msg, fields),
};
