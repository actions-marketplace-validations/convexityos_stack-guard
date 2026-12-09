#!/usr/bin/env node
// Zero-dependency CI gate & scheduled drift/deprecation detector for Vitna.
//
// Supports two modes:
//   1. Keyless Stackfile mode (`--stackfile vitna.stack.json`):
//      Checks every workload's incumbent SKU against Vitna's public Witness
//      deprecation schedule (`/api/v1/switched-off`) and market tape
//      (`/api/v1/markets/model/tape`).
//   2. Authenticated Org Exposure mode (`--api-key $VITNA_KEY` or `VITNA_KEY`):
//      Reads live org dependency exposure (`/api/v1/org/exposure`) and rollout
//      watchdog status (`/api/v1/org/watchdog`) for upcoming sunsets, stale
//      standing decisions, and drift alerts.
//
// Writes GitHub Actions outputs (`GITHUB_OUTPUT`) and Job Summary markdown
// (`GITHUB_STEP_SUMMARY`) automatically when running inside GitHub Actions.

import { appendFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_BASE_URL = "https://vitna.ai";
const DEFAULT_WINDOW_DAYS = 60;
const MS_PER_DAY = 86_400_000;

/**
 * Normalize a model/SKU slug for resilient comparison across provider prefixes
 * (e.g. `openai/gpt-4o-mini` vs `gpt-4o-mini`).
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeModelSlug(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Match a workload incumbent SKU against a deprecation row's `skuId` / `slug` / `model`.
 *
 * @param {string} incumbent
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
function matchesDeprecation(incumbent, entry) {
  const target = normalizeModelSlug(incumbent);
  if (!target) return false;
  const bare = target.includes("/") ? target.slice(target.indexOf("/") + 1) : target;
  const candidates = [entry?.skuId, entry?.sku_id, entry?.slug, entry?.model, entry?.id]
    .map(normalizeModelSlug)
    .filter(Boolean);
  for (const cand of candidates) {
    const candBare = cand.includes("/") ? cand.slice(cand.indexOf("/") + 1) : cand;
    if (cand === target || candBare === bare) return true;
  }
  return false;
}

/**
 * Extract days remaining until a sunset date (`YYYY-MM-DD` or ISO timestamp).
 *
 * @param {unknown} dateStr
 * @param {Date} now
 * @returns {number | null}
 */
function daysUntil(dateStr, now) {
  if (typeof dateStr !== "string" || !dateStr.trim()) return null;
  const parsed = Date.parse(dateStr.trim());
  if (!Number.isFinite(parsed)) return null;
  return Math.ceil((parsed - now.getTime()) / MS_PER_DAY);
}

/**
 * Evaluate a `vitna.stack.json` Stackfile against Witness switched-off
 * deprecations and optional model tape rows.
 *
 * @param {{
 *   stackfile: Record<string, any>,
 *   switchedOff: Array<Record<string, any>>,
 *   tapeRows?: Array<Record<string, any>>,
 *   deprecationWindowDays?: number,
 *   now?: Date,
 * }} input
 */
export function evaluateStackfileDrift({
  stackfile,
  switchedOff = [],
  tapeRows = [],
  deprecationWindowDays = DEFAULT_WINDOW_DAYS,
  now = new Date(),
}) {
  const workloads = Array.isArray(stackfile?.workloads) ? stackfile.workloads : [];
  /** @type {Array<{ severity: "critical" | "warning" | "info", kind: string, workloadId: string, sku: string, message: string, daysRemaining?: number | null, replacement?: string | null }>} */
  const findings = [];

  const tapeIndex = new Map();
  for (const row of tapeRows) {
    const slug = normalizeModelSlug(row?.skuId ?? row?.slug ?? row?.id);
    if (slug) tapeIndex.set(slug, row);
    if (slug.includes("/")) tapeIndex.set(slug.slice(slug.indexOf("/") + 1), row);
  }

  let deprecatedCount = 0;
  let imminentCount = 0;

  for (const wl of workloads) {
    const workloadId = String(wl?.id ?? wl?.slug ?? wl?.name ?? "unknown");
    const incumbent = String(wl?.incumbentSkuId ?? wl?.incumbent ?? "").trim();
    if (!incumbent) continue;

    const depHit = switchedOff.find((entry) => matchesDeprecation(incumbent, entry));
    if (depHit) {
      deprecatedCount += 1;
      const sunsetDate =
        depHit.sunsetOn ?? depHit.retiredOn ?? depHit.shutdownDate ?? depHit.date ?? null;
      const remaining = daysUntil(sunsetDate, now);
      const replacement = depHit.replacement ?? depHit.recommendedReplacement ?? null;
      const isImminent = remaining === null || remaining <= deprecationWindowDays;
      if (isImminent) imminentCount += 1;

      findings.push({
        severity: isImminent ? "critical" : "warning",
        kind: "model_deprecation",
        workloadId,
        sku: incumbent,
        daysRemaining: remaining,
        replacement: replacement ? String(replacement) : null,
        message:
          remaining !== null
            ? `${incumbent} is scheduled for shutdown on ${sunsetDate} (${remaining}d remaining)${replacement ? `; recommended replacement: ${replacement}` : ""}.`
            : `${incumbent} appears on the Witness switched-off deprecation register${replacement ? `; recommended replacement: ${replacement}` : ""}.`,
      });
    }

    if (tapeIndex.size > 0) {
      const norm = normalizeModelSlug(incumbent);
      const bare = norm.includes("/") ? norm.slice(norm.indexOf("/") + 1) : norm;
      const tapeRow = tapeIndex.get(norm) ?? tapeIndex.get(bare);
      if (tapeRow && String(tapeRow.status ?? "").toLowerCase() === "deprecated" && !depHit) {
        deprecatedCount += 1;
        imminentCount += 1;
        findings.push({
          severity: "critical",
          kind: "model_deprecation",
          workloadId,
          sku: incumbent,
          daysRemaining: null,
          replacement: null,
          message: `${incumbent} is marked deprecated on the live Witness model tape.`,
        });
      }
    }
  }

  const driftDetected = findings.some((f) => f.severity === "critical" || f.severity === "warning");

  return {
    schema: "vitna.stack-guard.v1",
    mode: "stackfile",
    generatedAt: now.toISOString(),
    workloadsChecked: workloads.length,
    deprecatedCount,
    imminentCount,
    staleDecisionCount: 0,
    driftDetected,
    findings,
  };
}

/**
 * Evaluate live `GET /api/v1/org/exposure` (+ optional `/api/v1/org/watchdog`)
 * payloads into the unified Stack Guard report.
 *
 * @param {{
 *   exposure: Record<string, any>,
 *   watchdog?: Record<string, any> | null,
 *   deprecationWindowDays?: number,
 *   now?: Date,
 * }} input
 */
export function evaluateOrgExposure({
  exposure,
  watchdog = null,
  deprecationWindowDays = DEFAULT_WINDOW_DAYS,
  now = new Date(),
}) {
  const data = exposure?.data ?? exposure ?? {};
  const deprecations = Array.isArray(data.deprecations)
    ? data.deprecations
    : Array.isArray(data.upcomingDeprecations)
      ? data.upcomingDeprecations
      : [];
  const staleDecisions = Array.isArray(data.staleDecisions) ? data.staleDecisions : [];
  const workloadsChecked = Array.isArray(data.workloads)
    ? data.workloads.length
    : Number(data.summary?.workloadCount ?? 0);

  /** @type {Array<{ severity: "critical" | "warning" | "info", kind: string, workloadId: string, sku: string, message: string, daysRemaining?: number | null, replacement?: string | null }>} */
  const findings = [];
  let imminentCount = 0;

  for (const dep of deprecations) {
    const sunsetDate = dep.sunsetOn ?? dep.retiredOn ?? dep.shutdownDate ?? dep.date ?? null;
    const remaining = daysUntil(sunsetDate, now);
    const isImminent = remaining === null || remaining <= deprecationWindowDays;
    if (isImminent) imminentCount += 1;

    findings.push({
      severity: isImminent ? "critical" : "warning",
      kind: "model_deprecation",
      workloadId: String(dep.workloadId ?? dep.workload ?? "org"),
      sku: String(dep.skuId ?? dep.sku ?? dep.model ?? "unknown"),
      daysRemaining: remaining,
      replacement: dep.replacement ? String(dep.replacement) : null,
      message:
        dep.message ??
        `${String(dep.skuId ?? dep.sku ?? "SKU")} scheduled for retirement${sunsetDate ? ` on ${sunsetDate}` : ""}${remaining !== null ? ` (${remaining}d remaining)` : ""}.`,
    });
  }

  for (const stale of staleDecisions) {
    findings.push({
      severity: "warning",
      kind: "stale_decision",
      workloadId: String(stale.workloadId ?? stale.workload ?? "org"),
      sku: String(stale.incumbentSkuId ?? stale.skuId ?? "unknown"),
      message:
        stale.reason ??
        stale.message ??
        `Standing decision for ${String(stale.workloadId ?? "workload")} has drifted from current Witness market prices.`,
    });
  }

  const watchdogVerdict = String(watchdog?.data?.verdict ?? watchdog?.verdict ?? "").toLowerCase();
  if (watchdogVerdict && watchdogVerdict !== "healthy" && watchdogVerdict !== "ok") {
    findings.push({
      severity: watchdogVerdict === "critical" || watchdogVerdict === "degraded" ? "critical" : "warning",
      kind: "watchdog_drift",
      workloadId: "org",
      sku: "rollout",
      message: `Rollout watchdog verdict is "${watchdogVerdict}".`,
    });
  }

  const driftDetected = findings.length > 0;
  return {
    schema: "vitna.stack-guard.v1",
    mode: "org-exposure",
    generatedAt: now.toISOString(),
    workloadsChecked,
    deprecatedCount: deprecations.length,
    imminentCount,
    staleDecisionCount: staleDecisions.length,
    driftDetected,
    findings,
  };
}

/**
 * Render a clean GitHub Job Summary markdown report.
 *
 * @param {ReturnType<typeof evaluateStackfileDrift>} report
 * @returns {string}
 */
export function formatStackGuardMarkdown(report) {
  const statusBadge =
    report.imminentCount > 0
      ? "ACTION REQUIRED (imminent model deprecation)"
      : report.driftDetected
        ? "DRIFT DETECTED"
        : "CLEAN";

  const lines = [
    `## Vitna Stack Guard: ${statusBadge}`,
    "",
    `- **Mode**: \`${report.mode}\``,
    `- **Workloads checked**: ${report.workloadsChecked}`,
    `- **Deprecated incumbents**: ${report.deprecatedCount} (${report.imminentCount} imminent)`,
    `- **Stale standing decisions**: ${report.staleDecisionCount}`,
    `- **Checked at**: ${report.generatedAt}`,
    "",
  ];

  if (report.findings.length === 0) {
    lines.push("No model deprecations or standing decision drift detected.");
  } else {
    lines.push("| Severity | Kind | Workload | SKU | Detail |");
    lines.push("|---|---|---|---|---|");
    for (const f of report.findings) {
      lines.push(
        `| \`${f.severity}\` | \`${f.kind}\` | \`${f.workloadId}\` | \`${f.sku}\` | ${f.message.replace(/\|/g, "\\|")} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Decide CI exit code from report + policy flags.
 *
 * @param {ReturnType<typeof evaluateStackfileDrift>} report
 * @param {{ failOnDeprecation?: boolean, failOnDrift?: boolean }} options
 * @returns {number}
 */
export function exitCodeForReport(report, { failOnDeprecation = true, failOnDrift = false } = {}) {
  if (failOnDeprecation && report.imminentCount > 0) return 1;
  if (failOnDrift && report.driftDetected) return 1;
  return 0;
}

/**
 * Parse CLI flags cleanly.
 *
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseStackGuardArgs(argv, env = process.env) {
  const opts = {
    stackfile: "",
    apiKey: env.VITNA_KEY ?? env.VITNA_API_KEY ?? "",
    baseUrl: (env.VITNA_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
    deprecationWindowDays: DEFAULT_WINDOW_DAYS,
    failOnDeprecation: true,
    failOnDrift: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stackfile" && argv[i + 1]) opts.stackfile = argv[++i];
    else if (arg === "--api-key" && argv[i + 1]) opts.apiKey = argv[++i];
    else if (arg === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i].replace(/\/+$/, "");
    else if (arg === "--deprecation-window-days" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n >= 0) opts.deprecationWindowDays = n;
    } else if (arg === "--fail-on-deprecation") opts.failOnDeprecation = true;
    else if (arg === "--no-fail-on-deprecation") opts.failOnDeprecation = false;
    else if (arg === "--fail-on-drift") opts.failOnDrift = true;
    else if (arg === "--no-fail-on-drift") opts.failOnDrift = false;
    else if (arg === "--json") opts.json = true;
  }

  return opts;
}

/**
 * Execute Stack Guard end-to-end with injectable `fetchImpl`.
 */
export async function runStackGuard(opts, { fetchImpl = globalThis.fetch, now = new Date() } = {}) {
  let report;

  if (opts.apiKey && !opts.stackfile) {
    const headers = { authorization: `Bearer ${opts.apiKey}`, accept: "application/json" };
    const expRes = await fetchImpl(`${opts.baseUrl}/api/v1/org/exposure`, { headers });
    if (!expRes.ok) {
      throw new Error(`GET /api/v1/org/exposure answered HTTP ${expRes.status}`);
    }
    const exposure = await expRes.json();

    let watchdog = null;
    try {
      const wdRes = await fetchImpl(`${opts.baseUrl}/api/v1/org/watchdog`, { headers });
      if (wdRes.ok) watchdog = await wdRes.json();
    } catch {
      // Optional enrichment.
    }

    report = evaluateOrgExposure({
      exposure,
      watchdog,
      deprecationWindowDays: opts.deprecationWindowDays,
      now,
    });
  } else {
    const stackPath = opts.stackfile || "vitna.stack.json";
    const stackfile = JSON.parse(await readFile(stackPath, "utf8"));

    const [switchedRes, tapeRes] = await Promise.all([
      fetchImpl(`${opts.baseUrl}/api/v1/switched-off`, { headers: { accept: "application/json" } }),
      fetchImpl(`${opts.baseUrl}/api/v1/markets/model/tape`, { headers: { accept: "application/json" } }).catch(
        () => null,
      ),
    ]);
    if (!switchedRes.ok) {
      throw new Error(`GET /api/v1/switched-off answered HTTP ${switchedRes.status}`);
    }
    const switchedJson = await switchedRes.json();
    const switchedOff = Array.isArray(switchedJson?.data)
      ? switchedJson.data
      : Array.isArray(switchedJson?.models)
        ? switchedJson.models
        : Array.isArray(switchedJson)
          ? switchedJson
          : [];

    let tapeRows = [];
    if (tapeRes && tapeRes.ok) {
      const tapeJson = await tapeRes.json();
      tapeRows = Array.isArray(tapeJson?.data) ? tapeJson.data : [];
    }

    report = evaluateStackfileDrift({
      stackfile,
      switchedOff,
      tapeRows,
      deprecationWindowDays: opts.deprecationWindowDays,
      now,
    });
  }

  return report;
}

async function main() {
  const opts = parseStackGuardArgs(process.argv.slice(2));
  const report = await runStackGuard(opts);
  const markdown = formatStackGuardMarkdown(report);

  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  }
  if (process.env.GITHUB_OUTPUT) {
    const outputs = [
      `drift_detected=${report.driftDetected}`,
      `deprecated_count=${report.deprecatedCount}`,
      `imminent_count=${report.imminentCount}`,
      `stale_decision_count=${report.staleDecisionCount}`,
      `finding_count=${report.findings.length}`,
    ].join("\n");
    await appendFile(process.env.GITHUB_OUTPUT, `${outputs}\n`, "utf8");
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(markdown);
  }

  process.exitCode = exitCodeForReport(report, {
    failOnDeprecation: opts.failOnDeprecation,
    failOnDrift: opts.failOnDrift,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`vitna-stack-guard: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
