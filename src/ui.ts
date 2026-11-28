export type UiMode = "quiet" | "normal" | "verbose" | "debug";

const ANSI = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", blue: "\x1b[34m", cyan: "\x1b[36m",
};

export class Ui {
  mode: UiMode = "normal";
  private lastProgress = 0;
  private progressOpen = false;
  readonly tty = !!process.stdout.isTTY;
  readonly color = this.tty && !process.env.NO_COLOR;

  configure(opts: { quiet?: boolean; verbose?: boolean; debug?: boolean } = {}): void {
    this.mode = opts.quiet ? "quiet" : opts.debug ? "debug" : opts.verbose ? "verbose" : "normal";
  }

  c(text: string, color: keyof typeof ANSI): string {
    return this.color ? `${ANSI[color]}${text}${ANSI.reset}` : text;
  }

  get columns(): number {
    return Math.max(50, process.stdout.columns ?? 80);
  }

  private fit(s: string): string {
    const max = this.columns - 1;
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
  }

  line(s = "", level: "info" | "detail" | "always" = "info"): void {
    if (this.progressOpen) this.endProgress();
    if (this.mode === "quiet" && level !== "always") return;
    if (level === "detail" && this.mode === "normal") return;
    console.log(s);
  }

  warn(s: string): void {
    if (this.progressOpen) this.endProgress();
    if (this.mode !== "quiet") console.error(this.c(s, "yellow"));
  }

  error(s: string): void {
    if (this.progressOpen) this.endProgress();
    console.error(this.c(s, "red"));
  }

  progress(label: string, done: number, total?: number): void {
    if (this.mode === "quiet") return;
    const now = Date.now();
    if (now - this.lastProgress < 100) return;
    this.lastProgress = now;
    const pct = total && total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : undefined;
    const width = 18;
    const filled = pct === undefined ? Math.floor((now / 200) % width) : Math.floor((pct / 100) * width);
    const bar = "█".repeat(filled).padEnd(width, "░");
    const text = this.fit(`${bar} ${label} ${done}${total ? `/${total}` : ""}${pct !== undefined ? ` ${pct}%` : ""}`);
    if (this.tty) {
      process.stdout.write(`\r${text}\x1b[K`);
      this.progressOpen = true;
    }
  }

  endProgress(finalText?: string): void {
    if (this.progressOpen && this.tty) process.stdout.write(`\r\x1b[K`);
    this.progressOpen = false;
    if (finalText) this.line(finalText);
  }

  box(title: string, lines: string[]): void {
    const width = Math.min(this.columns - 2, Math.max(title.length + 4, ...lines.map((x) => x.length + 4), 34));
    const top = `┌${"─".repeat(width - 2)}┐`;
    const mid = (s: string) => `│ ${s.padEnd(width - 4)} │`;
    const bot = `└${"─".repeat(width - 2)}┘`;
    this.line(this.c(top, "cyan"), "always");
    this.line(this.c(mid(title), "cyan"), "always");
    this.line(this.c(`├${"─".repeat(width - 2)}┤`, "cyan"), "always");
    for (const l of lines) this.line(mid(l), "always");
    this.line(this.c(bot, "cyan"), "always");
  }

  summary(rows: [string, string][]): void {
    const w = Math.max(...rows.map(([k]) => k.length), 0);
    for (const [k, v] of rows) this.line(`  ${k.padEnd(w)}  ${v}`, "always");
  }
}

export const ui = new Ui();
