/**
 * MCP server over stdio.
 *
 * It exposes local, deterministic tools. It never uploads a document and never
 * calls a paid model or a remote service.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { auditPdf, VERSION } from './audit.js';
import { inspectPdf, toInspectMarkdown, INSPECT_SECTIONS } from './inspect.js';
import { validateWithVerapdf, toVerapdfMarkdown, VERAPDF_FLAVOURS } from './verapdf.js';
import { renderHtml } from './html.js';
import { toJson, toMarkdown, toSummary, toSarif, toCsvRow, CSV_HEADER, compareReports, topFixRules } from './report.js';
import { RULES, RULE_BY_ID, MANUAL_CHECKS, MANUAL_BY_ID, SCORING } from '../rules/catalog.js';

const DEFAULT_MAX_FINDINGS = 500;
const DEFAULT_MAX_FILES = 1000;
const DEFAULT_MAX_DEPTH = 8;
const SEVERITY_ENUM = ['critical', 'serious', 'moderate', 'minor', 'advisory'];

const INSTRUCTIONS = `pdf-a11y-audit is a local PDF accessibility triage and inspection tool. It reads a PDF on this machine and returns cited findings plus two triage scores (blockingScore for PDF/UA-critical issues, polishScore for quality issues). It never uploads a document, never calls a model and never opens a network connection.

Tools:
- audit_pdf: Triage one PDF (format: "summary" default, "markdown", "json", "html" or "sarif").
- inspect_pdf_structure: Inspect headings, bookmarks, figures, form fields, tables, links, fonts, metadata and page types without running a full scoring pass.
- audit_batch: Triage a folder of PDFs (fail-soft per file).
- validate_with_verapdf: Run an optional local veraPDF CLI validation check (ua1, ua2, wt1a, wt1r, wcag22, auto); returns clean install guidance when veraPDF is not installed.
- explain_finding: Explain any automated rule or manual check ID.
- list_checks: Browse the 62 automated rules and 10 manual checks.
- compare_reports: Diff two JSON reports for the same document.
- render_report: Re-render an existing JSON report as self-contained HTML.

Relative paths and the default HTML output resolve against the server process working directory, so prefer absolute paths or pass output explicitly.

The scores are triage signals, not PDF/UA conformance scores. A clean audit does not certify accessibility: manual checks (contrast, alt-text quality, reading order, OCR accuracy, screen reader pass) remain mandatory, and conformance decisions need veraPDF or PAC plus a screen reader. Writers (audit_pdf/render_report with output, format html) refuse to replace an existing file unless overwrite:true is passed.`;

function text(value) {
  return { content: [{ type: 'text', text: String(value) }] };
}

function error(message) {
  return { content: [{ type: 'text', text: String(message) }], isError: true };
}

async function collectPdfPaths(inputs, { recursive = true, maxFiles = DEFAULT_MAX_FILES, maxDepth = DEFAULT_MAX_DEPTH } = {}) {
  const out = [];
  const visitedDirs = new Set();
  let truncated = false;
  async function walk(input, depth) {
    if (out.length >= maxFiles) { truncated = true; return; }
    const absolute = path.resolve(process.cwd(), input);
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat) throw new Error(`Not found: ${input}`);
    if (stat.isFile()) { out.push(absolute); return; }
    if (!stat.isDirectory() || depth > maxDepth) return;
    let real = absolute;
    try { real = await fs.realpath(absolute); } catch { /* keep absolute */ }
    if (visitedDirs.has(real)) return;
    visitedDirs.add(real);
    const entries = await fs.readdir(absolute, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(absolute, entry.name);
      let isPdfFile = entry.isFile() && /\.pdf$/i.test(entry.name);
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        const target = await fs.stat(full).catch(() => null);
        isPdfFile = isPdfFile || !!(target && target.isFile() && /\.pdf$/i.test(entry.name));
        isDirectory = !!(target && target.isDirectory());
      }
      if (isPdfFile) {
        out.push(full);
        if (out.length >= maxFiles) { truncated = true; return; }
      }
      if (recursive && isDirectory) await walk(full, depth + 1);
    }
  }
  for (const input of inputs) await walk(input, 0);
  return { files: [...new Set(out)], truncated };
}

function ruleTier(ruleId) {
  return (SCORING[ruleId] && SCORING[ruleId].tier) || 'info';
}

function rulesMarkdown() {
  const automated = RULES.map((rule) => `| \`${rule.id}\` | ${rule.category} | ${rule.severity} | ${ruleTier(rule.id)} | ${rule.title} |`).join('\n');
  const manual = MANUAL_CHECKS.map((rule) => `| \`${rule.id}\` | ${rule.category} | manual | info | ${rule.title} |`).join('\n');
  return `# pdf-a11y-audit checks

Automated checks are deterministic. Manual checks are listed in every report and
must not be treated as passed by the auditor. Tiers: blocking = PDF/UA-critical
or serious and feeds blockingScore; polish = quality and feeds polishScore;
info = reported but never scored.

| Rule | Category | Severity | Tier | Title |
|---|---|---|---|---|
${automated}
${manual}

Generated by pdf-a11y-audit ${VERSION}.`;
}

function explainRule(id) {
  const rule = RULE_BY_ID.get(id) || MANUAL_BY_ID.get(id);
  if (!rule) return null;
  const standards = (rule.standards || []).map((item) => `- ${item.name} ${item.ref}`).join('\n') || '- Manual review';
  return `## ${rule.title}

**Rule:** \`${rule.id}\`  
**Category:** ${rule.category}  
**Severity:** ${rule.severity}${rule.automated === false ? ' (manual)' : ''}${rule.automated === false ? '' : `  
**Tier:** ${ruleTier(rule.id)}`}

${rule.summary}

${rule.why ? `**Why it matters:** ${rule.why}\n` : ''}${rule.guidance ? `**How to test:** ${rule.guidance}\n` : ''}${rule.remediation ? `**Remediation:** ${rule.remediation}\n` : ''}
**Standards**
${standards}`;
}

function scoreLine(report) {
  return `${report.file.name}: ${report.summary.status} · blocking ${report.summary.blockingScore}/100 · polish ${report.summary.polishScore}/100 · ${report.summary.findings} finding${report.summary.findings === 1 ? '' : 's'} (${report.summary.occurrences} occurrences)`;
}

function envelope(report, output, includeTopFixes = false) {
  return {
    summary: report.summary,
    file: report.file,
    ...(includeTopFixes ? {
      topFixes: topFixRules(report, 5).map((finding) => ({
        ruleId: finding.ruleId,
        title: finding.title,
        severity: finding.severity,
        tier: finding.tier || ruleTier(finding.ruleId),
        occurrences: finding.occurrences || 1,
        remediation: finding.remediation,
      })),
    } : {}),
    ...(output ? { output } : {}),
  };
}

async function writeTarget(target, contents, overwrite) {
  const absolute = path.resolve(process.cwd(), target);
  const existing = await fs.stat(absolute).catch(() => null);
  if (existing && !overwrite) {
    throw new Error(`Refusing to overwrite ${absolute}. Pass overwrite: true, or choose a new output path.`);
  }
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, contents, 'utf8');
  return absolute;
}

function defaultHtmlPath(filePath) {
  const absolute = path.resolve(process.cwd(), filePath);
  const extension = path.extname(absolute);
  const stem = path.basename(absolute, extension);
  return path.join(process.cwd(), `${stem}-a11y-report.html`);
}

const summaryEnvelopeSchema = z.object({
  summary: z.object({
    status: z.string(),
    score: z.number(),
    blockingScore: z.number(),
    polishScore: z.number(),
    findings: z.number(),
    occurrences: z.number(),
  }).passthrough(),
  file: z.object({ name: z.string(), bytes: z.number(), sha256: z.string() }).passthrough(),
  topFixes: z.array(z.object({
    ruleId: z.string(),
    title: z.string(),
    severity: z.string(),
    tier: z.string(),
    occurrences: z.number(),
    remediation: z.string(),
  })).optional(),
  output: z.string().optional(),
});

const comparisonSchema = z.object({
  compatible: z.boolean(),
  reason: z.string().optional(),
  before: z.object({}).passthrough().optional(),
  after: z.object({}).passthrough().optional(),
  scoreDelta: z.object({}).passthrough().optional(),
  newFindings: z.array(z.object({}).passthrough()).optional(),
  fixedFindings: z.array(z.object({}).passthrough()).optional(),
  persisting: z.array(z.object({}).passthrough()).optional(),
  summary: z.object({}).passthrough().optional(),
});

let auditQueue = Promise.resolve();

/** Serialize audits: pdf-lib warning suppression and PDF.js page memory are process-global. */
function enqueueAudit(task) {
  const run = auditQueue.then(task, task);
  auditQueue = run.catch(() => {});
  return run;
}

export function createServer() {
  const server = new McpServer(
    { name: 'pdf-a11y-audit', version: VERSION, title: 'PDF Accessibility Audit (local triage)' },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool('audit_pdf', {
    title: 'Audit a PDF',
    description: 'Audit one local PDF for accessibility structure, headings, tables, figures, forms, reading order, fonts, scans, metadata and navigation. Returns a compact summary by default, or Markdown, JSON, SARIF or a self-contained HTML report. No upload and no model call. Scores are triage signals, not a conformance certificate.',
    inputSchema: {
      path: z.string().describe('Path to a local PDF file (absolute, or relative to the server working directory)'),
      format: z.enum(['summary', 'json', 'markdown', 'html', 'sarif']).optional().describe('Output format (default summary)'),
      output: z.string().optional().describe('Write the report to this path (HTML uses <name>-a11y-report.html in the current directory when omitted)'),
      maxFindings: z.number().int().positive().max(5000).optional().describe('Maximum findings to return; scores and counts always use every finding (default 500)'),
      offset: z.number().int().min(0).optional().describe('Skip this many findings before returning them (pagination; scores are unaffected)'),
      minSeverity: z.enum(SEVERITY_ENUM).optional().describe('Only return findings at or above this severity (scores are unaffected)'),
      overwrite: z.boolean().optional().describe('Allow replacing an existing output file (default false)'),
    },
    outputSchema: summaryEnvelopeSchema.shape,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ path: filePath, format = 'summary', output, maxFindings, offset = 0, minSeverity, overwrite = false }, extra) => {
    try {
      const report = await enqueueAudit(() => auditPdf(filePath, { maxFindings: maxFindings || DEFAULT_MAX_FINDINGS, offset, minSeverity, signal: extra && extra.signal }));
      if (format === 'sarif') {
        const sarif = toSarif(report);
        if (output) {
          const target = await writeTarget(output, sarif, overwrite);
          return { content: [{ type: 'text', text: `${scoreLine(report)}\n\nSARIF report: ${target}` }], structuredContent: envelope(report, target, true) };
        }
        return { content: [{ type: 'text', text: sarif }], structuredContent: envelope(report, undefined, true) };
      }
      if (format === 'json') {
        const json = toJson(report);
        if (output) {
          const target = await writeTarget(output, json, overwrite);
          return { content: [{ type: 'text', text: `${scoreLine(report)}\n\nJSON report: ${target}` }], structuredContent: envelope(report, target, true) };
        }
        return { content: [{ type: 'text', text: json }], structuredContent: envelope(report, undefined, true) };
      }
      if (format === 'html') {
        const target = await writeTarget(output || defaultHtmlPath(filePath), renderHtml(report), overwrite);
        return { content: [{ type: 'text', text: `${scoreLine(report)}\n\nHTML report: ${target}` }], structuredContent: envelope(report, target, true) };
      }
      if (format === 'markdown') {
        const markdown = toMarkdown(report);
        if (output) {
          const target = await writeTarget(output, markdown, overwrite);
          return { content: [{ type: 'text', text: `${scoreLine(report)}\n\nMarkdown report: ${target}` }], structuredContent: envelope(report, target, true) };
        }
        return { content: [{ type: 'text', text: markdown }], structuredContent: envelope(report, undefined, true) };
      }
      const summary = toSummary(report);
      if (output) {
        const target = await writeTarget(output, summary, overwrite);
        return { content: [{ type: 'text', text: `${summary}\n\nSummary written to: ${target}` }], structuredContent: envelope(report, target, true) };
      }
      return { content: [{ type: 'text', text: summary }], structuredContent: envelope(report, undefined, true) };
    } catch (err) {
      return error(`Audit failed: ${err && err.message || err}`);
    }
  });

  server.registerTool('inspect_pdf_structure', {
    title: 'Inspect PDF structure',
    description: 'Inspect a local PDF’s accessibility anatomy without running a full scoring pass: metadata, heading tree, bookmarks, figures and alt text, form fields and /TU tooltips, tables, links, fonts and per-page text/image breakdown. Read-only and local.',
    inputSchema: {
      path: z.string().describe('Path to a local PDF file (absolute, or relative to the server working directory)'),
      sections: z.array(z.enum(INSPECT_SECTIONS)).optional().describe('Subset of sections to return (defaults to all)'),
      maxItems: z.number().int().positive().max(1000).optional().describe('Maximum items per section (default 100)'),
      format: z.enum(['markdown', 'json']).optional().describe('Output format (default markdown)'),
    },
    outputSchema: {
      tool: z.string(),
      version: z.string(),
      file: z.object({ name: z.string(), bytes: z.number(), sha256: z.string() }).passthrough(),
      sectionsIncluded: z.array(z.string()),
      truncated: z.object({}).passthrough(),
      metadata: z.object({}).passthrough().optional(),
      headings: z.object({}).passthrough().optional(),
      outline: z.object({}).passthrough().optional(),
      figures: z.object({}).passthrough().optional(),
      forms: z.object({}).passthrough().optional(),
      tables: z.object({}).passthrough().optional(),
      links: z.object({}).passthrough().optional(),
      fonts: z.object({}).passthrough().optional(),
      pages: z.object({}).passthrough().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ path: filePath, sections, maxItems, format = 'markdown' }, extra) => {
    try {
      const result = await enqueueAudit(() => inspectPdf(filePath, { sections, maxItems, signal: extra && extra.signal }));
      const outputText = format === 'json' ? JSON.stringify(result, null, 2) : toInspectMarkdown(result);
      return { content: [{ type: 'text', text: outputText }], structuredContent: result };
    } catch (err) {
      return error(`Inspect failed: ${err && err.message || err}`);
    }
  });

  server.registerTool('validate_with_verapdf', {
    title: 'Validate with local veraPDF',
    description: 'Run the locally installed veraPDF CLI against a PDF for machine PDF/UA or WTPDF conformance validation (never uploads). Returns structured install guidance when veraPDF is not installed on PATH.',
    inputSchema: {
      path: z.string().describe('Path to a local PDF file (absolute, or relative to the server working directory)'),
      flavour: z.enum(VERAPDF_FLAVOURS).optional().describe('Validation profile flavour (default ua1)'),
      verapdfPath: z.string().optional().describe('Path or command name for the veraPDF CLI (default verapdf)'),
      maxRules: z.number().int().positive().max(500).optional().describe('Maximum failed rules to return (default 50)'),
      format: z.enum(['markdown', 'json']).optional().describe('Output format (default markdown)'),
    },
    outputSchema: {
      available: z.boolean(),
      compliant: z.boolean().nullable(),
      flavour: z.string(),
      file: z.string(),
      profileName: z.string().optional(),
      statement: z.string().optional(),
      passedRules: z.number().optional(),
      failedRules: z.number().optional(),
      passedChecks: z.number().optional(),
      failedChecks: z.number().optional(),
      totalFailureRules: z.number().optional(),
      failures: z.array(z.object({}).passthrough()).optional(),
      reason: z.string().optional(),
      installHint: z.string().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ path: filePath, flavour, verapdfPath, maxRules, format = 'markdown' }, extra) => {
    try {
      const result = await validateWithVerapdf(filePath, { flavour, verapdfPath, maxRules, signal: extra && extra.signal });
      const outputText = format === 'json' ? JSON.stringify(result, null, 2) : toVerapdfMarkdown(result);
      return { content: [{ type: 'text', text: outputText }], structuredContent: result };
    } catch (err) {
      return error(`veraPDF validation failed: ${err && err.message || err}`);
    }
  });

  server.registerTool('audit_batch', {
    title: 'Audit a folder of PDFs',
    description: 'Audit every PDF in one or more local files or directories and return a compact comparison table. Files that fail to parse are reported individually instead of aborting the batch. Use format "json" for full reports.',
    inputSchema: {
      paths: z.array(z.string()).min(1).describe('Files or directories to scan'),
      recursive: z.boolean().optional().describe('Walk subdirectories (default true)'),
      format: z.enum(['json', 'markdown', 'csv']).optional().describe('Output format (default markdown)'),
      maxFindings: z.number().int().positive().max(5000).optional(),
      minSeverity: z.enum(SEVERITY_ENUM).optional(),
      maxFiles: z.number().int().positive().max(10000).optional().describe('Stop collecting after this many PDFs (default 1000)'),
      maxDepth: z.number().int().positive().max(64).optional().describe('Maximum directory depth (default 8)'),
    },
    outputSchema: {
      count: z.number(),
      succeeded: z.number(),
      failed: z.number(),
      truncated: z.boolean(),
      reports: z.array(z.object({ summary: z.object({}).passthrough(), file: z.object({}).passthrough() }).passthrough()),
      errors: z.array(z.object({ file: z.string(), error: z.string() }).passthrough()),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ paths, recursive = true, format = 'markdown', maxFindings, minSeverity, maxFiles, maxDepth }, extra) => {
    try {
      const collected = await collectPdfPaths(paths, { recursive, maxFiles: maxFiles || DEFAULT_MAX_FILES, maxDepth: maxDepth || DEFAULT_MAX_DEPTH });
      if (!collected.files.length) return error('No PDF files found.');
      const reports = [];
      const errors = [];
      for (const file of collected.files) {
        try {
          reports.push(await enqueueAudit(() => auditPdf(file, { maxFindings: maxFindings || DEFAULT_MAX_FINDINGS, minSeverity, signal: extra && extra.signal })));
        } catch (err) {
          errors.push({ file, error: String(err && err.message || err) });
        }
      }
      const structured = {
        count: collected.files.length,
        succeeded: reports.length,
        failed: errors.length,
        truncated: collected.truncated,
        reports: reports.map((report) => envelope(report)),
        errors,
      };
      if (!reports.length) {
        return { content: [{ type: 'text', text: `No PDF could be audited.\n${errors.map((entry) => `- ${entry.file}: ${entry.error}`).join('\n')}` }], isError: true, structuredContent: structured };
      }
      if (format === 'json') return { content: [{ type: 'text', text: JSON.stringify({ reports, errors }, null, 2) }], structuredContent: structured };
      if (format === 'csv') return { content: [{ type: 'text', text: [CSV_HEADER, ...reports.map(toCsvRow)].join('\n') }], structuredContent: structured };
      const lines = ['# PDF accessibility batch', '', '| File | Status | Blocking | Polish | Findings | Critical | Serious | Moderate |', '|---|---:|---:|---:|---:|---:|---:|---:|'];
      for (const report of reports) {
        lines.push(`| ${report.file.name} | ${report.summary.status} | ${report.summary.blockingScore} | ${report.summary.polishScore} | ${report.summary.findings} | ${report.summary.critical} | ${report.summary.serious} | ${report.summary.moderate} |`);
      }
      lines.push('', `${reports.length} PDF${reports.length === 1 ? '' : 's'} audited${errors.length ? `, ${errors.length} failed to parse` : ''}${collected.truncated ? ` (collection stopped at ${collected.files.length} files)` : ''}. Full findings: format "json".`);
      if (errors.length) {
        lines.push('', '## Files that could not be audited', '');
        for (const entry of errors) lines.push(`- ${entry.file}: ${entry.error}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: structured };
    } catch (err) {
      return error(`Batch audit failed: ${err && err.message || err}`);
    }
  });

  server.registerTool('explain_finding', {
    title: 'Explain a finding',
    description: 'Return the rule description, severity, tier, standards mapping and remediation guidance for any automated rule ID (such as pdfua.tagged or figures.missing-alt) or manual check ID (such as manual.color-contrast).',
    inputSchema: { ruleId: z.string().describe('Rule ID or manual check ID, for example figures.missing-alt or manual.color-contrast') },
    outputSchema: {
      ruleId: z.string(),
      title: z.string(),
      category: z.string(),
      severity: z.string(),
      tier: z.string(),
      automated: z.boolean(),
      summary: z.string(),
      remediation: z.string().optional(),
      guidance: z.string().optional(),
      standards: z.array(z.object({ name: z.string(), ref: z.string() })),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ ruleId }) => {
    const content = explainRule(ruleId);
    const automatedRule = RULE_BY_ID.get(ruleId);
    const rule = automatedRule || MANUAL_BY_ID.get(ruleId);
    if (!content || !rule) return error(`Unknown rule: ${ruleId}`);
    const isAutomated = Boolean(automatedRule);
    return {
      content: [{ type: 'text', text: content }],
      structuredContent: {
        ruleId: rule.id,
        title: rule.title,
        category: rule.category,
        severity: rule.severity || 'advisory',
        tier: isAutomated ? ruleTier(rule.id) : 'info',
        automated: isAutomated,
        summary: rule.summary,
        ...(rule.remediation ? { remediation: rule.remediation } : {}),
        ...(rule.guidance ? { guidance: rule.guidance } : {}),
        standards: rule.standards || [],
      },
    };
  });

  server.registerTool('list_checks', {
    title: 'List checks',
    description: 'List the audit rule catalog, including manual checks. Filter by category, severity, tier or automation status.',
    inputSchema: {
      category: z.string().optional(),
      severity: z.enum(SEVERITY_ENUM).optional(),
      tier: z.enum(['blocking', 'polish', 'info']).optional(),
      automated: z.boolean().optional(),
    },
    outputSchema: {
      count: z.number(),
      checks: z.array(z.object({
        id: z.string(),
        title: z.string(),
        category: z.string(),
        severity: z.string(),
        tier: z.string(),
        automated: z.boolean(),
      }).passthrough()),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ category, severity, tier, automated }) => {
    let rows = RULES.map((rule) => ({ id: rule.id, title: rule.title, category: rule.category, severity: rule.severity, tier: ruleTier(rule.id), automated: true }));
    if (automated === false) rows = MANUAL_CHECKS.map((rule) => ({ id: rule.id, title: rule.title, category: rule.category, severity: 'advisory', tier: 'info', automated: false }));
    else if (automated !== true) rows = [...rows, ...MANUAL_CHECKS.map((rule) => ({ id: rule.id, title: rule.title, category: rule.category, severity: 'advisory', tier: 'info', automated: false }))];
    if (category) rows = rows.filter((rule) => rule.category.toLowerCase() === String(category).toLowerCase());
    if (severity) rows = rows.filter((rule) => rule.severity === severity);
    if (tier) rows = rows.filter((rule) => rule.tier === tier);
    if (!rows.length) return { content: [{ type: 'text', text: 'No checks matched.' }], structuredContent: { count: 0, checks: [] } };
    const markdown = ['| Rule | Category | Severity | Tier | Automated | Title |', '|---|---|---|---|---|---|', ...rows.map((rule) => `| \`${rule.id}\` | ${rule.category} | ${rule.severity} | ${rule.tier} | ${rule.automated ? 'yes' : 'no'} | ${rule.title} |`)].join('\n');
    return { content: [{ type: 'text', text: markdown }], structuredContent: { count: rows.length, checks: rows } };
  });

  server.registerTool('compare_reports', {
    title: 'Compare two audit reports',
    description: 'Compare two pdf-a11y-audit JSON reports for the same document and list new, fixed and persisting rules plus score changes. Refuses to compare different documents unless allowDifferent is true.',
    inputSchema: {
      before: z.string().describe('Path to the earlier JSON report'),
      after: z.string().describe('Path to the later JSON report'),
      allowDifferent: z.boolean().optional().describe('Allow comparing reports for different documents (default false)'),
    },
    outputSchema: comparisonSchema.shape,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ before, after, allowDifferent }) => {
    try {
      const read = async (file) => JSON.parse(await fs.readFile(path.resolve(process.cwd(), file), 'utf8'));
      const result = compareReports(await read(before), await read(after), { allowDifferent: !!allowDifferent });
      if (!result.compatible) return { content: [{ type: 'text', text: `Comparison refused: ${result.reason}` }], structuredContent: result, isError: true };
      const lines = [
        '# Audit comparison',
        '',
        `${result.before.name} → ${result.after.name}`,
        '',
        `Blocking score ${result.before.blockingScore} → ${result.after.blockingScore} (${result.scoreDelta.blocking >= 0 ? '+' : ''}${result.scoreDelta.blocking}) · polish ${result.before.polishScore} → ${result.after.polishScore} (${result.scoreDelta.polish >= 0 ? '+' : ''}${result.scoreDelta.polish})`,
        '',
        `New rules: ${result.summary.new} · Fixed: ${result.summary.fixed} · Persisting: ${result.summary.persisting}`,
        '',
      ];
      for (const [label, list] of [['New', result.newFindings], ['Fixed', result.fixedFindings], ['Persisting', result.persisting]]) {
        if (!list.length) continue;
        lines.push(`## ${label}`, '');
        for (const item of list) {
          if (label === 'Persisting') lines.push(`- \`${item.ruleId}\` — ${item.occurrencesBefore} → ${item.occurrencesAfter} occurrence(s) (${item.delta >= 0 ? '+' : ''}${item.delta})`);
          else lines.push(`- \`${item.ruleId}\` — ${item.title}${item.occurrences ? ` (${item.occurrences} occurrence(s))` : ''}`);
        }
        lines.push('');
      }
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: result };
    } catch (err) {
      return error(`Comparison failed: ${err && err.message || err}`);
    }
  });

  server.registerTool('render_report', {
    title: 'Render a JSON report as HTML',
    description: 'Turn an existing pdf-a11y-audit JSON report into the self-contained HTML report. Refuses to replace an existing file unless overwrite is true.',
    inputSchema: {
      report: z.string().describe('Path to a JSON report'),
      output: z.string().optional().describe('HTML output path'),
      overwrite: z.boolean().optional().describe('Allow replacing an existing file (default false)'),
    },
    outputSchema: {
      output: z.string(),
      summary: z.object({}).passthrough().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ report, output, overwrite = false }) => {
    try {
      const json = JSON.parse(await fs.readFile(path.resolve(process.cwd(), report), 'utf8'));
      if (!json || json.tool !== 'pdf-a11y-audit' || !json.summary) throw new Error('The file is not a pdf-a11y-audit JSON report.');
      const extension = path.extname(report);
      const target = await writeTarget(output || path.join(process.cwd(), `${path.basename(report, extension)}.html`), renderHtml(json), overwrite);
      return {
        content: [{ type: 'text', text: `HTML report written to ${target}` }],
        structuredContent: { output: target, summary: json.summary },
      };
    } catch (err) {
      return error(`Render failed: ${err && err.message || err}`);
    }
  });

  server.registerResource('rules', 'remediate://rules', {
    title: 'PDF accessibility audit rules',
    description: 'The complete rule catalog, including tiers and manual checks.',
    mimeType: 'text/markdown',
  }, async () => ({ contents: [{ uri: 'remediate://rules', mimeType: 'text/markdown', text: rulesMarkdown() }] }));

  server.registerResource('methodology', 'remediate://methodology', {
    title: 'Audit methodology, scores and limits',
    description: 'What the auditor checks, what it cannot check, how the two triage scores work and how to use the result.',
    mimeType: 'text/markdown',
  }, async () => ({
    contents: [{
      uri: 'remediate://methodology',
      mimeType: 'text/markdown',
      text: `# pdf-a11y-audit methodology

The auditor reads the PDF object model, the structure tree, the parent tree and
the PDF.js text layer locally. It checks tagged structure, headings, tables,
figures, forms, lists, links, fonts, scanned pages, marked content, artifact
nesting, metadata, encryption, XFA and navigation.

## Scores

Every report exposes two 0-100 triage scores:

- **blockingScore** subtracts capped penalties for PDF/UA-critical and serious
  findings (missing tag tree, no text layer, unembedded fonts, untagged content,
  unnamed form fields, invalid table structure, and so on).
- **polishScore** subtracts capped penalties for moderate, minor and advisory
  findings (display title, bookmark quality, list numbering, metadata details).

Each rule contributes at most its cap, grouped root causes are charged once, and
page-level defects are counted once so score does not depend on page count or on
how many findings the caller asked to display. Information-only checks are
reported but never scored, and advisory findings can never round a report to 100.

These are triage scores, not PDF/UA conformance scores. This tool is not a
PDF/UA validator: use veraPDF or PAC for machine validation, and complete the
manual checks (contrast, alt-text quality, reading order, OCR accuracy, screen
reader pass) before making a conformance claim.

## Local only

The audit never uploads a document and never calls a model or a remote API.
Relative paths resolve against the server working directory; prefer absolute
paths or pass an explicit output path.
`,
    }],
  }));

  server.registerPrompt('audit_and_plan', {
    title: 'Audit a PDF and build a remediation plan',
    description: 'Use the local auditor, then turn the findings into a prioritized remediation plan.',
    argsSchema: { path: z.string().describe('Local PDF path') },
  }, async ({ path: filePath }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Audit the local PDF at ${filePath} with pdf-a11y-audit using format "markdown" or "json". Group findings by blocking and polish tier, identify the five fixes with the highest accessibility impact, and produce a remediation plan with an owner and acceptance criterion for each. Call out the manual checks that must be completed before claiming conformance. Do not claim the document is compliant merely because the automated audit passes: the scores are triage signals, not a conformance certificate.`,
      },
    }],
  }));

  server.registerPrompt('triage_folder', {
    title: 'Triage a folder of PDFs',
    description: 'Batch-audit a local folder, rank the highest-risk documents, inspect top failures and build a phased remediation queue.',
    argsSchema: { path: z.string().describe('Local folder path containing PDFs') },
  }, async ({ path: folderPath }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Run audit_batch on the local folder ${folderPath} to triage every PDF. Rank the documents by lowest blockingScore and call out any scanned or untagged files first. For the three highest-risk PDFs, run inspect_pdf_structure (metadata, headings, forms, figures, pages) to see concrete defects. Produce a phased remediation queue with quick wins vs structural rebuilds. Do not claim conformance from automated triage scores; note that veraPDF/PAC and a screen-reader check are required for conformance claims.`,
      },
    }],
  }));

  return server;
}

export async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`pdf-a11y-audit MCP ${VERSION} ready (local only, cwd: ${process.cwd()})`);
}
