/**
 * Optional local bridge to the veraPDF CLI for machine PDF/UA validation.
 *
 * Uses execFile (never a shell) and never opens a network connection. When
 * veraPDF is not installed locally, returns a structured { available: false }
 * object with install guidance instead of throwing.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VERAPDF_FLAVOURS = ['ua1', 'ua2', 'wt1a', 'wt1r', 'wcag22', 'auto'];

function parseValidationResult(parsed) {
  const jobs = parsed && parsed.report && Array.isArray(parsed.report.jobs) ? parsed.report.jobs : [];
  if (!jobs.length) return null;
  const raw = jobs[0].validationResult;
  if (Array.isArray(raw)) return raw[0] || null;
  return raw || null;
}

export async function validateWithVerapdf(filePath, options = {}) {
  const flavour = options.flavour || 'ua1';
  if (!VERAPDF_FLAVOURS.includes(flavour)) {
    throw new Error(`Unsupported veraPDF flavour "${flavour}". Expected one of: ${VERAPDF_FLAVOURS.join(', ')}`);
  }
  const absolutePath = path.resolve(process.cwd(), filePath);
  const stat = await fs.stat(absolutePath).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new Error(`File not found: ${filePath}`);
  }

  const verapdfPath = options.verapdfPath || 'verapdf';
  const maxRules = Math.min(500, Math.max(1, Number(options.maxRules || 50)));
  const timeoutMs = Math.min(300000, Math.max(1000, Number(options.timeoutMs || 60000)));
  const args = flavour === 'auto'
    ? ['--format', 'json', absolutePath]
    : ['--flavour', flavour, '--format', 'json', absolutePath];

  let stdout = '';
  let execErr = null;
  try {
    const res = await execFileAsync(verapdfPath, args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      signal: options.signal || undefined,
    });
    stdout = res.stdout || '';
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        available: false,
        compliant: null,
        flavour,
        file: path.basename(absolutePath),
        reason: `veraPDF CLI ("${verapdfPath}") was not found on PATH.`,
        installHint: 'Install veraPDF locally (macOS: brew install verapdf; Linux/Windows: https://verapdf.org/software/) or use audit_pdf for zero-dependency local triage.',
      };
    }
    // veraPDF exits with code 1 for non-compliant PDFs while still emitting valid JSON.
    stdout = err && typeof err.stdout === 'string' ? err.stdout : '';
    execErr = err;
  }

  let parsed = null;
  if (stdout && stdout.trim()) {
    try { parsed = JSON.parse(stdout); } catch { parsed = null; }
  }
  const vr = parseValidationResult(parsed);
  if (!vr) {
    const detail = execErr ? (execErr.stderr || execErr.message || String(execErr)).trim() : 'No validationResult in veraPDF JSON output.';
    throw new Error(`veraPDF validation failed: ${detail}`);
  }

  const details = vr.details || {};
  const ruleSummaries = Array.isArray(details.ruleSummaries)
    ? details.ruleSummaries
      .filter((rule) => rule.status === 'failed' || Number(rule.failedChecks) > 0)
      .map((rule) => ({
        clause: rule.clause || '',
        testNumber: rule.testNumber ?? null,
        specification: rule.specification || '',
        description: rule.description || '',
        failedChecks: Number(rule.failedChecks || 0),
        passedChecks: Number(rule.passedChecks || 0),
        object: rule.object || '',
        test: rule.test || '',
      }))
    : [];

  return {
    available: true,
    compliant: Boolean(vr.compliant),
    flavour,
    file: path.basename(absolutePath),
    profileName: vr.profileName || '',
    statement: vr.statement || '',
    passedRules: Number(details.passedRules ?? 0),
    failedRules: Number(details.failedRules ?? 0),
    passedChecks: Number(details.passedChecks ?? 0),
    failedChecks: Number(details.failedChecks ?? 0),
    totalFailureRules: ruleSummaries.length,
    failures: ruleSummaries.slice(0, maxRules),
  };
}

export function toVerapdfMarkdown(result) {
  if (!result.available) {
    return [
      `# veraPDF validation — ${result.file}`,
      '',
      `**Status:** unavailable (flavour: \`${result.flavour}\`)`,
      '',
      result.reason,
      '',
      result.installHint,
    ].join('\n');
  }

  const lines = [
    `# veraPDF validation — ${result.file}`,
    '',
    `**Status:** ${result.compliant ? 'COMPLIANT' : 'NON-COMPLIANT'} · **Profile:** ${result.profileName || result.flavour}`,
    `**Rules:** ${result.passedRules} passed / ${result.failedRules} failed · **Checks:** ${result.passedChecks} passed / ${result.failedChecks} failed`,
  ];
  if (result.statement) lines.push('', result.statement);

  if (result.failures && result.failures.length) {
    lines.push('', '## Failed rules', '', '| Clause | Test | Failed checks | Description |', '|---|---:|---:|---|');
    for (const rule of result.failures) {
      const desc = String(rule.description || '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
      lines.push(`| ${rule.clause} | ${rule.testNumber ?? '—'} | ${rule.failedChecks} | ${desc} |`);
    }
    if (result.totalFailureRules > result.failures.length) {
      lines.push('', `_…${result.totalFailureRules - result.failures.length} more failed rules omitted._`);
    }
  }
  return lines.join('\n');
}
