import { parseArgs } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FileEntry, Finding, Rules } from "./types.ts";
import { scan } from "./scanner.ts";
import {
  appBackupFindings, classifyFile, emptyDirFindings, extractedArchiveFindings,
  nestedDupFindings, nodeModulesFindings, protectedReason, rotateBackups,
  SKIP_SCAN_DIRS,
  type ClassifyCtx, type StructureInfo,
} from "./classifier.ts";
import {
  acquireLock, applyFindings, checkFuses, confirmPrompt, FuseError, runningCwds,
} from "./cleaner.ts";
import { findDuplicates } from "./dedupe.ts";
import { emptyTrash, lastRunId, listTrash, log, purgeOldTrash, restore, restoreRun, toTrash, trashSize } from "./trash.ts";
import { createInterface } from "node:readline/promises";
import { MIRROR_PAIRS, compareDirs, mirrorLine, overlapReport, projectSizes } from "./mirrors.ts";
import { LETTER_NAMES, printDupReport, printFindings, scanSummary, summarizeFindings } from "./report.ts";
import { recordRun, statsReport, growthAlerts } from "./stats.ts";
import { diffMap, loadSizes, refreshMap } from "./map.ts";
import { remoteLoop } from "./remote.ts";
import { CS_HOME, diskInfo, matchAny, mb, normRel, sizeFmt } from "./util.ts";
import { cfg } from "./config.ts";
import { configureLogger, logger } from "./logger.ts";
import { ui } from "./ui.ts";

const exec = promisify(execFile);
const BASE = join(import.meta.dirname, "..");
const RULES_FILE = join(BASE, "rules.json");
const IGNORE_FILE = join(BASE, "ignore.json");
const REPORT_FILE = cfg.reportFile;
const RULES_VERSION = 1;

const DEFAULT_ROOT = cfg.root;

const { values: v } = parseArgs({
  args: process.argv.slice(2),
  strict: false,
  options: {
    scan: { type: "boolean" }, apply: { type: "boolean" }, agressivo: { type: "boolean" },
    perfil: { type: "string" }, alvo: { type: "string" }, only: { type: "string" },
    skip: { type: "string" }, dup: { type: "boolean" }, auto: { type: "boolean" },
    "prune-modules": { type: "boolean" }, termux: { type: "boolean" }, root: { type: "string" },
    age: { type: "string" }, restore: { type: "string" }, "empty-trash": { type: "boolean" },
    "refresh-map": { type: "boolean" }, "diff-map": { type: "boolean" }, stats: { type: "boolean" },
    ignore: { type: "string" }, unignore: { type: "string" }, explicar: { type: "string" },
    doctor: { type: "boolean" }, "instalar-agenda": { type: "boolean" },
    "confirmo-grande": { type: "boolean" }, top: { type: "string" }, remote: { type: "boolean" },
    daemon: { type: "boolean" }, intervalo: { type: "string" }, "a-cada": { type: "string" },
    status: { type: "boolean" },
    desfazer: { type: "boolean" }, interativo: { type: "boolean" },
    yes: { type: "boolean" }, "dry-run": { type: "boolean" }, verbose: { type: "boolean" },
    quiet: { type: "boolean" }, debug: { type: "boolean" }, menu: { type: "boolean" },
    help: { type: "boolean" },
  },
});

configureLogger({ quiet: !!v.quiet, verbose: !!v.verbose, debug: !!v.debug });
ui.configure({ quiet: !!v.quiet, verbose: !!v.verbose, debug: !!v.debug });

let interrompido = false;
let sinalRecebido = "";
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    interrompido = true;
    sinalRecebido = sig;
    ui.error(`\n${sig} recebido — parando com segurança...`);
    setTimeout(() => process.exit(sig === "SIGINT" ? 130 : 143), 1_000).unref();
  });
}

const flags = v as Record<string, unknown>;
const aplicarSolicitado = (): boolean => !!v.apply && !v["dry-run"];
let confirmacaoAplicacao = false;

async function confirmarAplicacao(itens: number, bytes: number): Promise<boolean> {
  if (!aplicarSolicitado()) return false;
  if (v.yes || confirmacaoAplicacao) return true;
  confirmacaoAplicacao = await confirmPrompt(
    `Aplicar limpeza de ${itens} itens (${mb(bytes)} MB), sempre passando pela lixeira?`,
  );
  return confirmacaoAplicacao;
}

/** Menu inicial pensado para celular: uma escolha, sem perguntas em cascata. */
async function aplicarMenuInicial(): Promise<void> {
  const semFlags = process.argv.slice(2).length === 0;
  if ((!semFlags && !v.menu) || !process.stdin.isTTY) return;
  ui.box("Clean Select", [
    "1  limpeza rápida",
    "2  limpeza completa",
    "3  só cache/temporários",
    "4  só duplicatas",
    "5  simulação (não apaga)",
    "6  estatísticas",
    "0  sair",
  ]);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const escolha = (await rl.question("escolha: ")).trim();
  rl.close();
  if (escolha === "1") { flags["perfil"] = "diario"; flags["apply"] = true; }
  else if (escolha === "2") { flags["perfil"] = "semanal"; flags["apply"] = true; }
  else if (escolha === "3") { flags["only"] = "D,E,H,I"; flags["apply"] = true; }
  else if (escolha === "4") { flags["dup"] = true; flags["auto"] = true; flags["only"] = "M"; flags["apply"] = true; }
  else if (escolha === "5") { flags["scan"] = true; flags["dry-run"] = true; }
  else if (escolha === "6") { flags["stats"] = true; }
  else process.exit(0);
}

async function loadRules(): Promise<Rules> {
  const r = JSON.parse(await readFile(RULES_FILE, "utf8")) as Rules;
  if (r.version > RULES_VERSION) throw new Error(`rules.json v${r.version} > suportado v${RULES_VERSION}`);
  return r;
}

async function loadIgnore(): Promise<string[]> {
  try {
    return (JSON.parse(await readFile(IGNORE_FILE, "utf8")) as { ignore: string[] }).ignore ?? [];
  } catch {
    return [];
  }
}

async function writeReport(texto: string): Promise<string> {
  try {
    await writeFile(REPORT_FILE, texto);
    return REPORT_FILE;
  } catch {
    const fallback = join(CS_HOME, "clean_select_relatorio.txt");
    try { await writeFile(fallback, texto); } catch { /* relatório nunca quebra o fluxo */ }
    return fallback;
  }
}

const PROFILES: Record<string, { only?: string[]; aggressive?: boolean; dupAuto?: boolean; prune?: boolean }> = {
  diario:     { only: ["D", "E", "F", "G", "H", "I"], dupAuto: true },
  semanal:    { only: ["A", "B", "D", "E", "F", "G", "H", "I", "J"], dupAuto: true, prune: true },
  profundo:   { aggressive: true, prune: true },
  emergencia: { only: ["D", "E", "H", "I", "M"], dupAuto: true },
};

function letterSet(s?: string): Set<string> | undefined {
  if (!s) return undefined;
  return new Set(s.toUpperCase().split(/[,; ]+/).filter(Boolean));
}

/* =================== varredura + classificação =================== */

async function runScan(root: string, ctx: ClassifyCtx, rules: Rules) {
  const t0 = Date.now();
  const findings: Finding[] = [];
  const info: StructureInfo = { dirs: new Set(), filesIn: new Set(), filesByDir: new Map(), nodeModulesProjects: [] };
  const projectDirs = new Set<string>();
  const pkgJsonDirs = new Set<string>();
  const nmDirs: string[] = [];
  const dedupeCandidates: FileEntry[] = [];
  const topFiles: FileEntry[] = [];
  const interesting = (rel: string) =>
    matchAny(rules.backupDirs, dirname(rel).replace(/\\/g, "/").toLowerCase() + "/") ||
    /backup|backups\/apps/i.test(rel) || /\.(zip|rar|7z|apk|xapk|apkm|apks)$/i.test(rel);

  const dirSizes = new Map<string, number>();
  let seen = 0;
  const stats = await scan({
    root,
    shouldStop: () => interrompido,
    // pula subárvores que nunca rendem achado nem dedupe (sessions, auth, creds...)
    skipDir: (rel, name) => SKIP_SCAN_DIRS.has(name.toLowerCase()),
    onDir: (rel, name) => {
      info.dirs.add(rel);
      if (name === "node_modules") nmDirs.push(rel);
      if (name === ".git") projectDirs.add(dirname(rel).replace(/\\/g, "/"));
    },
    onFile: (e) => {
      const base = basename(e.rel).toLowerCase();
      const parent = dirname(e.rel).replace(/\\/g, "/");
      dirSizes.set(parent, (dirSizes.get(parent) ?? 0) + e.size);
      info.filesIn.add(parent);
      seen++;
      ui.progress("varrendo arquivos", seen);
      if (base === "package.json" || base === "tsconfig.json" || base === "requirements.txt") {
        pkgJsonDirs.add(parent);
        projectDirs.add(parent);
      }
      const f = classifyFile(e, ctx);
      if (f) findings.push(f);
      else if (e.size === 0 && !protectedReason(e.rel) && !matchAny(ctx.ignoreGlobs, e.rel)
        && (!ctx.only || ctx.only.has("J")) && !ctx.skip?.has("J")) {
        findings.push({ ...e, ruleId: "J.zero", letter: "J", level: "confirmar", note: "arquivo de 0 bytes" });
      }
      if (interesting(e.rel)) {
        const arr = info.filesByDir.get(parent) ?? [];
        arr.push(e);
        info.filesByDir.set(parent, arr);
      }
      if (ctx.dedupe && e.size >= 4096) dedupeCandidates.push(e);
      if (e.size >= 50 * 1024 * 1024) {
        topFiles.push(e);
        topFiles.sort((a, b) => b.size - a.size);
        if (topFiles.length > 60) topFiles.pop();
      }
    },
  });

  for (const d of nmDirs) {
    const parent = dirname(d).replace(/\\/g, "/");
    if (pkgJsonDirs.has(parent)) info.nodeModulesProjects.push({ dir: d, parent });
  }

  const structural: Finding[] = [
    ...rotateBackups(info, rules.backupDirs, ctx),
    ...nodeModulesFindings(info),
    ...nestedDupFindings(info),
    ...emptyDirFindings(info),
    ...appBackupFindings(info),
  ];
  // zips extraídos: avaliar sobre os arquivos já coletados
  const flat: FileEntry[] = [];
  for (const arr of info.filesByDir.values()) flat.push(...arr);
  structural.push(...extractedArchiveFindings(flat, info));

  const allowed = (f: Finding) =>
    (!ctx.only || ctx.only.has(f.letter)) && !ctx.skip?.has(f.letter);
  const all = [...findings, ...structural].filter(allowed);

  return { stats, findings: all, dedupeCandidates, topFiles, projectDirs, info, dirSizes, ms: Date.now() - t0 };
}

/* =================== aplicação =================== */

async function applyAll(findings: Finding[], root: string, rules: Rules, totalFiles: number, runId: string): Promise<{ removed: number; failed: number; freed: number; byLetter: Record<string, number> }> {
  checkFuses(findings.filter((f) => f.level !== "relatorio"), totalFiles, { maxBytes: cfg.fuseMaxGb * 1024 ** 3, maxPercent: cfg.fuseMaxPct }, !!v["confirmo-grande"]);
  const auto = findings.filter((f) => f.level === "auto" && f.letter !== "K");
  const conf = findings.filter((f) => f.level === "confirmar");
  const cwds = await runningCwds();
  if (cwds.length) ui.line(`bots rodando em: ${cwds.join(", ")} (projetos serão pulados)`);

  // --alvo N GB: para assim que o espaço livre atingir a meta
  const alvoBytes = v.alvo ? Number(v.alvo) * 1024 ** 3 : Infinity;
  const freeNow = async () => (await diskInfo(root)).free;
  const reachedTarget = async () => (await freeNow()) >= alvoBytes;

  let freedTotal = 0;
  let removedTotal = 0;
  let failedTotal = 0;
  const freedByLetter: Record<string, number> = {};
  const doApply = async (list: Finding[]) => {
    const r = await applyFindings(list, { cwds, root, runId, shouldStop: async () => interrompido });
    freedTotal += r.freed;
    removedTotal += r.removed;
    failedTotal += r.failed;
    for (const [k, bytes] of Object.entries(r.byLetter)) {
      freedByLetter[k] = (freedByLetter[k] ?? 0) + bytes;
    }
    ui.line(`  removidos ${r.removed}, falhas ${r.failed}, ${mb(r.freed)} MB`);
  };

  const totalBytes = findings.filter((f) => f.level !== "relatorio").reduce((a, f) => a + f.size, 0);
  if (!(await confirmarAplicacao(auto.length + conf.length, totalBytes))) {
    ui.line("limpeza cancelada antes de apagar.");
    return { removed: 0, failed: 0, freed: 0, byLetter: {} };
  }

  if (auto.length && !(await reachedTarget())) {
    ui.line(`\n[auto] ${auto.length} itens, ${mb(auto.reduce((a, f) => a + f.size, 0))} MB`);
    await doApply(auto);
  }
  const byLetter = new Map<string, Finding[]>();
  for (const f of conf) {
    const a = byLetter.get(f.letter) ?? [];
    a.push(f);
    byLetter.set(f.letter, a);
  }
  for (const [L, arr] of byLetter) {
    if (await reachedTarget()) { ui.line(`\nalvo ${v.alvo}GB atingido — parando.`); break; }
    const bytes = arr.reduce((a, f) => a + f.size, 0);
    ui.line(`\n[confirmar] ${L} — ${LETTER_NAMES[L] ?? ""}: ${arr.length} itens, ${mb(bytes)} MB`);
    await doApply(arr);
  }
  await recordRun({
    date: new Date().toISOString(),
    profile: String(v.perfil ?? "manual"),
    freedByLetter, freedTotal, durationMs: 0,
  });
  try {
    await writeFile(REPORT_FILE, printFindings(findings, Number(v.top ?? cfg.topN)));
  } catch { /* fora do Android: ignora */ }
  return { removed: removedTotal, failed: failedTotal, freed: freedTotal, byLetter: freedByLetter };
}

/* =================== subcomandos simples =================== */

async function editIgnore(add?: string, del?: string): Promise<void> {
  const cur = new Set(await loadIgnore());
  if (add) cur.add(add);
  if (del) cur.delete(del);
  await writeFile(IGNORE_FILE, JSON.stringify({ ignore: [...cur] }, null, 2));
  ui.line(`ignore.json: ${cur.size} entradas.`);
}

async function doctor(root: string): Promise<void> {
  const ok = (b: boolean, msg: string) => ui.line(`${b ? "OK " : "FALHA"} ${msg}`);
  const [maj, min] = process.versions.node.split(".").map(Number);
  ok(maj > 22 || (maj === 22 && min >= 18), `node ${process.versions.node} (precisa 22.18+)`);
  try {
    const probe = join(root, ".clean_select_probe");
    await writeFile(probe, "x");
    const { rm } = await import("node:fs/promises");
    await rm(probe);
    ok(true, `escrita em ${root}`);
  } catch {
    ok(false, `sem permissão de escrita em ${root} (rode termux-setup-storage)`);
  }
  try {
    const dirs = (await readFile(join(BASE, "reference", "dirs.txt"), "utf8")).split("\n").filter(Boolean);
    ok(dirs.length > 0, `reference/dirs.txt: ${dirs.length} pastas`);
  } catch {
    ok(false, "reference/dirs.txt ausente — copie o mapa ou rode --refresh-map");
  }
  try {
    const r = await loadRules();
    ok(Array.isArray(r.rules) && r.rules.length > 0, `rules.json v${r.version}: ${r.rules.length} regras`);
  } catch (e) {
    ok(false, `rules.json inválido: ${String(e)}`);
  }
  const d = await diskInfo(root);
  ok(d.source !== "none", `espaço livre: ${sizeFmt(d.free)} / total ${sizeFmt(d.total)} [${d.source}]`);
  ui.line(`lixeira: ${mb(await trashSize())} MB`);
}

/* =================== main =================== */

async function main(): Promise<void> {
  await aplicarMenuInicial();
  const root = resolve(String(v.root ?? DEFAULT_ROOT)).replace(/\\/g, "/");
  const rules = await loadRules();
  await purgeOldTrash();

  // subcomandos que não varrem
  if (v.help) { ui.line(HELP); return; }
  if (v.doctor) return doctor(root);
  if (v.stats) return void ui.line(await statsReport());
  if (v.status) {
    try {
      const j = JSON.parse(await readFile(join(CS_HOME, "daemon.json"), "utf8"));
      ui.line("== daemon (heartbeat) ==");
      for (const [k, val] of Object.entries(j)) ui.line(`  ${k.padEnd(14)} ${val}`);
      const age = Date.now() - new Date(j.at).getTime();
      ui.line(age < 5 * 60_000 ? "\ndaemon VIVO (heartbeat <5min)" : `\ndaemon possivelmente morto (heartbeat há ${Math.round(age / 60000)}min)`);
    } catch {
      ui.line("daemon nunca rodou neste HOME (sem daemon.json).");
    }
    return;
  }
  if (v["refresh-map"]) { await refreshMap(root); ui.line("mapa regenerado em reference/."); return; }
  if (v["diff-map"]) {
    const novos = await diffMap(root);
    ui.line(novos.length ? `pastas novas (revisar):\n${novos.map((d) => "  " + d).join("\n")}` : "nenhuma pasta nova.");
    return;
  }
  if (v.restore !== undefined) {
    const okv = await restore(String(v.restore));
    ui.line(okv ? "restaurado." : "não encontrado. Ids:");
    if (!okv) for (const e of await listTrash()) ui.line(`  ${e.id}  ${e.original}`);
    return;
  }
  if (v["empty-trash"]) { ui.line(`lixeira esvaziada: ${mb(await emptyTrash())} MB`); return; }
  if (v.desfazer) {
    const runId = await lastRunId();
    if (!runId) { ui.line("nenhuma execução com itens na lixeira."); return; }
    const r = await restoreRun(runId);
    ui.line(`desfeito: ${r.ok} itens restaurados${r.fail ? `, ${r.fail} falhas` : ""} (run ${runId})`);
    return;
  }
  if (v.ignore !== undefined || v.unignore !== undefined) return editIgnore(v.ignore as string, v.unignore as string);
  if (v["instalar-agenda"]) {
    const home = process.env.HOME ?? "";
    // 1) boot: sobe o daemon toda vez que o Termux abre (Termux:Boot)
    try {
      const bootDir = join(home, ".termux", "boot");
      const { mkdir: mk, chmod } = await import("node:fs/promises");
      await mk(bootDir, { recursive: true });
      const boot = join(bootDir, "clean_select.sh");
      await writeFile(boot,
        `#!/data/data/com.termux/files/usr/bin/sh\n` +
        `termux-wake-lock\n` +
        `cd "${BASE}" && sh ./watchdog.sh >> ${home}/.clean_select/watchdog.out 2>&1 &\n`);
      await chmod(boot, 0o755);
      ui.line(`boot instalado: ${boot} (watchdog sobe junto com o Termux)`);
    } catch {
      ui.line("sem Termux:Boot — o daemon pode ser iniciado manualmente com --daemon");
    }
    // 2) job diário (madrugada) + semanal (domingo) via termux-job-scheduler
    try {
      await exec("termux-job-scheduler", ["--script", join(BASE, "run.sh"), "--period-ms", "86400000", "--persisted", "true"]);
      await exec("termux-job-scheduler", ["--script", join(BASE, "run-semanal.sh"), "--period-ms", "604800000", "--persisted", "true"]);
      // watchdog de plantão: a cada hora ressuscita o daemon se ele morreu
      await exec("termux-job-scheduler", ["--script", join(BASE, "check-alive.sh"), "--period-ms", "3600000", "--persisted", "true"]);
      ui.line("agendas instaladas: diária, semanal e check-alive (1h).");
    } catch {
      ui.line("termux-job-scheduler ausente — instale o app Termux:API. " +
        "Enquanto isso, watchdog.sh já recoloca o daemon se ele cair.");
    }
    ui.line("resumo: watchdog.sh recoloca o daemon a cada queda; " +
      "check-alive.sh ressuscita se até o watchdog morrer; boot sobe tudo.");
    return;
  }
  if (v.daemon) {
    // o daemon trava por ciclo (lock só durante a limpeza) e se guarda
    // contra instância dupla via pid do daemon.json — sem lock eterno
    try {
      const { daemonLoop } = await import("./daemon.ts");
      await daemonLoop(root, rules, {
        scan: async (mode) => {
          const ignore = await loadIgnore();
          // quanto mais apertado o espaço, menor a idade mínima e maior o escopo
          const ctx: ClassifyCtx = {
            rules,
            ageDays: mode === "emergencia" ? 0 : mode === "reforco" ? 1 : Number(v.age ?? cfg.ageDays),
            aggressive: mode === "emergencia",
            only: mode === "diario" ? new Set(["D", "E", "F", "G", "H", "I"]) : undefined,
            pruneModules: mode !== "diario",
            termux: !!v.termux,
            ignoreGlobs: ignore,
            dedupe: true,                       // o daemon sempre deduplica
          };
          const r = await runScan(root, ctx, rules);
          return {
            findings: r.findings,
            dedupeCandidates: r.dedupeCandidates,
            projectDirs: r.projectDirs,
            stats: r.stats,
            scanMs: r.ms,
          };
        },
      }, {
        checkMin: v.intervalo ? Number(v.intervalo) : undefined,
        runHours: v["a-cada"] ? Number(v["a-cada"]) : undefined,
      });
    } finally {
      await log("daemon encerrado");
    }
    return;
  }
  if (v.explicar !== undefined) {
    const target = normRel(String(v.explicar)).replace(new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`), "");
    const prot = protectedReason(target);
    if (prot) { ui.line(`${target}: PROTEGIDO — ${prot}`); return; }
    const ctx = await makeCtx();
    const fake: FileEntry = { path: join(root, target), rel: target, size: 1, mtimeMs: Date.now() - 1e10 };
    const f = classifyFile(fake, ctx);
    ui.line(f ? `${target}: regra ${f.ruleId} [${f.level}] letra ${f.letter}` : `${target}: nenhuma regra (fica de fora)`);
    return;
  }

  async function makeCtx(): Promise<ClassifyCtx> {
    const perfil = PROFILES[String(v.perfil ?? "")];
    return {
      rules,
      ageDays: Number(v.age ?? cfg.ageDays),
      aggressive: !!v.agressivo || !!perfil?.aggressive,
      only: letterSet(String(v.only ?? "")) ?? (perfil?.only ? new Set(perfil.only) : undefined),
      skip: letterSet(String(v.skip ?? "")),
      pruneModules: !!v["prune-modules"] || !!perfil?.prune,
      termux: !!v.termux,
      ignoreGlobs: await loadIgnore(),
      // só gasta memória coletando candidatos quando o dedupe realmente vai rodar
      dedupe: !!v.dup || !!v.auto || !!perfil?.dupAuto,
    };
  }

  if (v.remote) {
    const ctx = await makeCtx();
    return remoteLoop({
      status: async () => `livre: ${sizeFmt((await diskInfo(root)).free)} | lixeira ${mb(await trashSize())} MB`,
      dryRun: async () => {
        const r = await runScan(root, ctx, rules);
        return `${r.findings.length} itens, ${mb(r.findings.reduce((a, f) => a + f.size, 0))} MB`;
      },
      relatorio: async () => printFindings((await runScan(root, ctx, rules)).findings),
      stats: statsReport,
    });
  }

  // --apply sempre mostra a simulação antes da confirmação única; dry-run continua sendo o padrão sem a flag.

  const release = aplicarSolicitado() ? await acquireLock() : async () => {};
  const started = Date.now();
  try {
    const ctx = await makeCtx();
    const { stats, findings, dedupeCandidates, topFiles, projectDirs, dirSizes, ms } = await runScan(root, ctx, rules);
    ui.endProgress();
    ui.line(scanSummary(stats, ms));
    if (interrompido) {
      ui.line("\n== resumo parcial ==", "always");
      ui.summary([
        ["analisados", `${stats.files} arquivos / ${stats.dirs} pastas`],
        ["achados", `${findings.length} itens até agora`],
        ["erros", `${stats.ignored} ignorados`],
        ["sinal", sinalRecebido],
      ]);
      process.exit(130);
    }

    // L: top maiores arquivos + tamanho por projeto
    const topN = Number(v.top ?? cfg.topN);
    if (topFiles.length) {
      const list = topFiles.slice(0, Math.max(topN, 50));
      ui.line(`\n== L — maiores arquivos (50MB+) ==`, "detail");
      list.forEach((f, i) => {
        ui.line(`  ${String(i + 1).padStart(3)}  ${mb(f.size).padStart(9)} MB  ${f.rel}`, "detail");
      });
      if (v.interativo && process.stdin.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const ans = await rl.question("\nnúmeros p/ lixeira (ex.: 1 4 7) ou Enter p/ pular: ");
        rl.close();
        const picks = ans.split(/[ ,]+/).map(Number).filter((n) => n >= 1 && n <= list.length);
        const runId = `manual-${Date.now().toString(36)}`;
        for (const n of picks) {
          const f = list[n - 1];
          if (protectedReason(f.rel)) { ui.line(`  ${f.rel}: protegido, ignorado`); continue; }
          const id = await toTrash(f.path, { run: runId });
          ui.line(id ? `  -> lixeira ${id}` : `  falhou ${f.rel}`);
        }
      }
    }
    const projRows = projectSizes(dirSizes, topN);
    if (projRows.length) ui.line(`\n== L — tamanho por projeto ==\n${projRows.join("\n")}`, "detail");

    // C: espelhos de pasta comparados por hash
    if (!ctx.only || ctx.only.has("C")) {
      const mirrorFindings: Finding[] = [];
      for (const [a, b] of MIRROR_PAIRS) {
        const r = await compareDirs(root, a, b);
        if (!r) continue;
        ui.line(`== C ==  ${mirrorLine(r)}`);
        if (r.safeToRemove) {
          mirrorFindings.push({
            path: join(root, b), rel: b, size: 0, mtimeMs: 0,
            ruleId: "C", letter: "C", level: "confirmar", note: `espelho idêntico de ${a}`,
          });
        }
      }
      const ov = await overlapReport(root, "download/received from pc/hanork", "download/hanork-beta");
      if (ov) ui.line(`== C ==  ${ov}`);
      findings.push(...mirrorFindings);
    }

    const actionable = findings.filter((f) => f.level !== "relatorio");
    const reportOnly = findings.filter((f) => f.level === "relatorio");
    const detalhado = printFindings(findings, topN);
    const reportPath = await writeReport(detalhado);
    ui.line(summarizeFindings(findings));
    ui.line(`detalhes dos arquivos: ${reportPath}`);
    ui.line(printFindings(findings, topN), "detail");
    ui.line(`\ntotal sugerido: ${actionable.length} itens, ${mb(actionable.reduce((a, f) => a + f.size, 0))} MB` +
      ` | relatório-only: ${reportOnly.length}`);

    const runId = `run-${Date.now().toString(36)}`;
    let dupRemoved = 0;
    let dupFailed = 0;
    let dupFreed = 0;
    let dupGroups = 0;

    // M: dedupe
    if (v.dup || v.auto || PROFILES[String(v.perfil ?? "")]?.dupAuto) {
      const perfil = PROFILES[String(v.perfil ?? "")];
      const { groups } = await findDuplicates(dedupeCandidates, {
        priorities: rules.dedupePriority,
        autoZones: rules.dedupeAutoZones,
        auto: !!v.auto || !!perfil?.dupAuto,
        autoFull: !!cfg.dedupeAutoFull,
        projectDirs,
        onProgress: (m) => ui.progress(m, 0),
      });
      dupGroups = groups.length;
      if (groups.length) {
        const removiveis = groups.reduce((a, g) => a + g.remove.length, 0);
        const livre = groups.reduce((a, g) => a + g.size * g.remove.length, 0);
        ui.line(`== M — duplicados == ${groups.length} grupos, ${removiveis} removíveis, ${mb(livre)} MB`);
      }
      ui.endProgress();
      ui.line(printDupReport(groups), "detail");
      if (aplicarSolicitado()) {
        const dupFindings: Finding[] = [];
        const meta = new Map<string, { hash: string; keptOriginal: string }>();
        for (const g of groups) {
          for (const f of g.remove) {
            dupFindings.push({
              path: f.path, rel: f.rel, size: f.size, mtimeMs: f.mtimeMs,
              ruleId: "M", letter: "M", level: "auto",
            });
            meta.set(f.path, { hash: g.hash, keptOriginal: g.keep!.path });
          }
        }
        if (await confirmarAplicacao(dupFindings.length + actionable.length, dupFindings.reduce((a, f) => a + f.size, 0) + actionable.reduce((a, f) => a + f.size, 0))) {
          checkFuses([...dupFindings, ...actionable].filter((f) => f.level !== "relatorio"), stats.files, { maxBytes: cfg.fuseMaxGb * 1024 ** 3, maxPercent: cfg.fuseMaxPct }, !!v["confirmo-grande"]);
          const cwds = await runningCwds();
          const r = await applyFindings(dupFindings, { meta: (f) => meta.get(f.path) ?? {}, cwds, root, runId, shouldStop: async () => interrompido });
          dupRemoved = r.removed;
          dupFailed = r.failed;
          dupFreed = r.freed;
          ui.line(`dedupe: ${r.removed} removidos, ${mb(r.freed)} MB liberados.`);
        }
      }
    }

    // alerta de crescimento (P): compara com o reference/tamanhos.txt do mapa anterior
    const oldSizes = await loadSizes();
    const prefix = root.replace(/\/$/, "");
    const newSizes = new Map<string, number>();
    for (const [d, s] of dirSizes) newSizes.set(`${prefix}/${d}`, s);
    const alerts = growthAlerts(oldSizes, newSizes, cfg.growthAlertMb);
    if (alerts.length) ui.line(`\n!! crescimento >500MB/7d:\n${alerts.map((a) => "  " + a).join("\n")}`);

    if (!aplicarSolicitado()) {
      ui.line("\n== resumo da simulação ==", "always");
      ui.summary([
        ["analisados", `${stats.files} arquivos / ${stats.dirs} pastas`],
        ["sugeridos", `${actionable.length} itens (${mb(actionable.reduce((a, f) => a + f.size, 0))} MB)`],
        ["duplicatas", `${dupGroups} grupos`],
        ["erros", `${stats.ignored} ignorados`],
        ["tempo", `${((Date.now() - started) / 1000).toFixed(1)}s`],
      ]);
      ui.line("dry-run. Use --apply para executar; --yes confirma uma única vez.");
      return;
    }
    const aplicado = await applyAll(actionable, root, rules, stats.files, runId);
    const after = await diskInfo(root);
    const duracao = ((Date.now() - started) / 1000).toFixed(1);
    ui.line("\n== resumo final ==", "always");
    ui.summary([
      ["analisados", `${stats.files} arquivos / ${stats.dirs} pastas`],
      ["removidos", `${aplicado.removed + dupRemoved} itens (${mb(aplicado.freed + dupFreed)} MB)`],
      ["duplicatas", `${dupRemoved} cópias em ${dupGroups} grupos`],
      ["erros", `${aplicado.failed + dupFailed}`],
      ["espaço livre", after.source !== "none" ? sizeFmt(after.free) : "não verificado"],
      ["tempo", `${duracao}s`],
    ]);
    await logger.info("resumo da limpeza", {
      analisados: stats.files, removidos: aplicado.removed + dupRemoved,
      liberadoBytes: aplicado.freed + dupFreed, erros: aplicado.failed + dupFailed, duracaoMs: Date.now() - started,
    });
  } catch (e) {
    if (e instanceof FuseError) {
      ui.error(`ABORTADO — ${e.message}`);
      process.exit(3);
    }
    throw e;
  } finally {
    await release();
    await log(`run done root=${root}`);
    await logger.info("execução finalizada", { root, apply: aplicarSolicitado() });
  }
}

const HELP = `clean-select — limpador seguro p/ Termux (dry-run por padrão)

uso: node src/main.ts [--scan] [--apply] [flags]

  --menu                                        abre o menu visual interativo
  --perfil diario|semanal|profundo|emergencia   perfil de limpeza
  --only A,D,M / --skip B                       filtra letras de regra
  --dup [--auto] [--apply]                      deduplicação (M)
  --yes                                         confirma a limpeza uma única vez
  --dry-run                                     simula sem apagar (padrão)
  --verbose / --debug                           detalha a saída
  --quiet                                       só erros essenciais
  --prune-modules                               poda dentro de node_modules (A2)
  --agressivo                                   habilita regras [AGR]
  --root <pasta>                                raiz alternativa (testes)
  --age <dias>                                  idade mínima (default 3)
  --alvo <GB>                                   parar ao atingir N GB livres
  --restore <id>  --empty-trash  --desfazer     lixeira (desfazer = run inteira)
  --interativo                                  escolher maiores arquivos p/ lixeira
  --refresh-map  --diff-map                     mapa de pastas (reference/)
  --ignore <glob>  --unignore <glob>  --explicar <caminho>
  --stats  --doctor  --instalar-agenda  --remote
  --daemon [--intervalo <min>] [--a-cada <h>]   piloto automático contínuo
  --status                                      heartbeat do daemon (ao vivo)
  --confirmo-grande                             libera limpeza >5GB/>20%
  --top <n>                                     quantos itens por categoria
`;

await main();
