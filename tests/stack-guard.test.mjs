import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  evaluateOrgExposure,
  evaluateStackfileDrift,
  exitCodeForReport,
  formatStackGuardMarkdown,
  parseStackGuardArgs,
  runStackGuard,
} from "../scripts/stack-guard.mjs";

const FIXED_NOW = new Date("2026-12-04T00:00:00.000Z");

test("evaluateStackfileDrift flags imminent vs distant sunsets and tape deprecations", () => {
  const stackfile = {
    schema: "vitna.stackfile.v1",
    workloads: [
      { id: "acme/support", incumbentSkuId: "openai/gpt-4-turbo" },
      { id: "acme/coding", incumbentSkuId: "anthropic/claude-3-5-sonnet" },
      { id: "acme/search", incumbentSkuId: "deepseek/deepseek-v3" },
    ],
  };

  const switchedOff = [
    {
      skuId: "openai/gpt-4-turbo",
      sunsetOn: "2027-01-15",
      replacement: "openai/gpt-5.4-mini",
    },
    {
      skuId: "anthropic/claude-3-5-sonnet",
      sunsetOn: "2027-08-01",
      replacement: "anthropic/claude-sonnet-4.6",
    },
  ];

  const report = evaluateStackfileDrift({
    stackfile,
    switchedOff,
    deprecationWindowDays: 60,
    now: FIXED_NOW,
  });

  assert.equal(report.workloadsChecked, 3);
  assert.equal(report.deprecatedCount, 2);
  assert.equal(report.imminentCount, 1);
  assert.equal(report.driftDetected, true);
  assert.equal(report.findings.length, 2);
  assert.equal(report.findings[0].severity, "critical");
  assert.equal(report.findings[0].replacement, "openai/gpt-5.4-mini");
  assert.equal(report.findings[1].severity, "warning");

  assert.equal(exitCodeForReport(report, { failOnDeprecation: true, failOnDrift: false }), 1);
  assert.equal(exitCodeForReport(report, { failOnDeprecation: false, failOnDrift: false }), 0);
  assert.equal(exitCodeForReport(report, { failOnDeprecation: false, failOnDrift: true }), 1);

  const md = formatStackGuardMarkdown(report);
  assert.match(md, /ACTION REQUIRED/);
  assert.match(md, /openai\/gpt-4-turbo/);
  assert.match(md, /openai\/gpt-5\.4-mini/);
});

test("evaluateOrgExposure aggregates live org deprecations, stale decisions, and watchdog verdicts", () => {
  const report = evaluateOrgExposure({
    exposure: {
      data: {
        summary: { workloadCount: 4 },
        deprecations: [
          { workloadId: "acme/chat", skuId: "openai/gpt-4o", sunsetOn: "2027-06-01" },
        ],
        staleDecisions: [
          { workloadId: "acme/triage", incumbentSkuId: "anthropic/claude-opus-4", reason: "28% cheaper peer verified" },
        ],
      },
    },
    watchdog: { data: { verdict: "drift" } },
    deprecationWindowDays: 30,
    now: FIXED_NOW,
  });

  assert.equal(report.workloadsChecked, 4);
  assert.equal(report.deprecatedCount, 1);
  assert.equal(report.imminentCount, 0);
  assert.equal(report.staleDecisionCount, 1);
  assert.equal(report.driftDetected, true);
  assert.equal(report.findings.length, 3);
  assert.equal(exitCodeForReport(report, { failOnDeprecation: true, failOnDrift: false }), 0);
  assert.equal(exitCodeForReport(report, { failOnDeprecation: true, failOnDrift: true }), 1);
});

test("runStackGuard executes both keyless stackfile mode and authenticated org exposure mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vitna-stack-guard-"));
  try {
    const stackPath = join(dir, "vitna.stack.json");
    writeFileSync(
      stackPath,
      JSON.stringify({
        workloads: [{ id: "acme/agent", incumbentSkuId: "openai/gpt-5.4-mini" }],
      }),
    );

    const opts = parseStackGuardArgs(
      ["--stackfile", stackPath, "--deprecation-window-days", "45", "--fail-on-drift"],
      {},
    );
    assert.equal(opts.deprecationWindowDays, 45);
    assert.equal(opts.failOnDrift, true);

    const cleanReport = await runStackGuard(opts, {
      now: FIXED_NOW,
      fetchImpl: async (url) => {
        if (String(url).includes("/api/v1/switched-off")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: [{ slug: "openai/gpt-5.4-mini", status: "active" }] }), {
          status: 200,
        });
      },
    });
    assert.equal(cleanReport.driftDetected, false);
    assert.equal(exitCodeForReport(cleanReport, { failOnDeprecation: true, failOnDrift: true }), 0);

    let capturedAuth = "";
    const liveReport = await runStackGuard(
      parseStackGuardArgs(["--api-key", "vitna_push_test123"], {}),
      {
        now: FIXED_NOW,
        fetchImpl: async (url, init) => {
          capturedAuth = String(init?.headers?.authorization ?? "");
          if (String(url).includes("/api/v1/org/exposure")) {
            return new Response(
              JSON.stringify({
                data: {
                  summary: { workloadCount: 2 },
                  deprecations: [],
                  staleDecisions: [],
                },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ data: { verdict: "healthy" } }), { status: 200 });
        },
      },
    );
    assert.equal(capturedAuth, "Bearer vitna_push_test123");
    assert.equal(liveReport.mode, "org-exposure");
    assert.equal(liveReport.driftDetected, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
