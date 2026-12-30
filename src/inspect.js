/**
 * Read-only, deterministic PDF accessibility structure inspector.
 *
 * Complements auditPdf() by returning the actual heading outline, bookmarks,
 * figures (and alt text), form fields (and /TU tooltips), tables (headers,
 * Scope, Headers/ID), links, fonts, and per-page text/image breakdown.
 * Never uploads a document and never calls a model or network service.
 */
import { loadPdf } from './pdf.js';
import { VERSION } from './audit.js';
import { normalizeText, childrenMap, descendants, elementText } from './structure-utils.js';

export const INSPECT_SECTIONS = [
  'metadata',
  'headings',
  'outline',
  'figures',
  'forms',
  'tables',
  'links',
  'fonts',
  'pages',
];

function flattenOutline(items, depth = 1, out = []) {
  for (const item of items || []) {
    out.push({ title: normalizeText(item.title || ''), depth });
    if (item.items && item.items.length) flattenOutline(item.items, depth + 1, out);
  }
  return out;
}

function capItems(list, maxItems, truncated, key) {
  if (list.length > maxItems) {
    truncated[key] = list.length - maxItems;
    return list.slice(0, maxItems);
  }
  return list;
}

function mdCell(value) {
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

export async function inspectPdf(filePath, options = {}) {
  const doc = await loadPdf(filePath, { signal: options.signal });
  const maxItems = Math.min(1000, Math.max(1, Number(options.maxItems || 100)));
  const requested = Array.isArray(options.sections) && options.sections.length
    ? options.sections.filter((section) => INSPECT_SECTIONS.includes(section))
    : INSPECT_SECTIONS;
  const sectionsIncluded = requested.length ? [...new Set(requested)] : INSPECT_SECTIONS;
  const include = new Set(sectionsIncluded);
  const children = childrenMap(doc.structure.elements);
  const truncated = {};

  const result = {
    tool: 'pdf-a11y-audit',
    version: VERSION,
    file: { name: doc.fileName, bytes: doc.bytes, sha256: doc.sha256 },
    sectionsIncluded,
    truncated,
  };

  if (include.has('metadata')) {
    result.metadata = {
      pageCount: doc.pageCount,
      title: normalizeText(doc.metadata.title),
      xmpTitle: normalizeText(doc.xmpTitle),
      author: normalizeText(doc.metadata.author),
      subject: normalizeText(doc.metadata.subject),
      language: normalizeText(doc.language),
      displayDocTitle: Boolean(doc.displayDocTitle),
      tagged: Boolean(doc.structure.present),
      marked: Boolean(doc.structure.marked),
      parentTree: Boolean(doc.structure.present && doc.parentTree.present && doc.parentTree.byPage.size > 0),
      pdfuaClaim: Boolean(doc.pdfuaClaim),
      pdfuaPart: doc.pdfuaPart || '',
      headerVersion: doc.headerVersion || '',
      encrypted: Boolean(doc.encrypted),
      accessibilityExtraction: doc.encryption.allowsAccessibility,
      xfa: doc.xfa,
    };
  }

  if (include.has('headings')) {
    const allHeadings = doc.structure.elements
      .filter((element) => element.role === 'H' || /^H[1-6]$/.test(element.role))
      .map((element) => ({
        role: element.role,
        page: element.page ?? null,
        text: elementText(element, doc, children).slice(0, 240),
      }));
    result.headings = {
      total: allHeadings.length,
      items: capItems(allHeadings, maxItems, truncated, 'headings'),
    };
  }

  if (include.has('outline')) {
    const flat = flattenOutline(doc.outline);
    result.outline = {
      total: flat.length,
      items: capItems(flat, maxItems, truncated, 'outline'),
    };
  }

  if (include.has('figures')) {
    const allFigures = doc.structure.figures.map((element) => ({
      role: element.role,
      page: element.page ?? null,
      hasAlt: Boolean(element.hasAlt),
      alt: normalizeText(element.alt).slice(0, 240),
      hasActualText: Boolean(element.hasActualText),
      actualText: normalizeText(element.actualText).slice(0, 240),
    }));
    const missingAlt = doc.structure.figures.filter(
      (element) => !element.hasAlt && !element.hasActualText,
    ).length;
    result.figures = {
      total: allFigures.length,
      missingAlt,
      items: capItems(allFigures, maxItems, truncated, 'figures'),
    };
  }

  if (include.has('forms')) {
    const terminal = doc.fields.filter((field) => field.terminal);
    const items = terminal.map((field) => {
      const hasAccessibleName = Boolean(
        normalizeText(field.tooltip) || (field.altNames || []).some((alt) => normalizeText(alt)),
      );
      return {
        fqName: field.fqName || '',
        name: field.name || '',
        type: field.type || '',
        page: field.page ?? null,
        tooltip: normalizeText(field.tooltip),
        altNames: (field.altNames || []).map((alt) => normalizeText(alt)).filter(Boolean),
        hasAccessibleName,
        widgetCount: field.widgetCount || 1,
      };
    });
    result.forms = {
      total: items.length,
      missingAccessibleName: items.filter((item) => !item.hasAccessibleName).length,
      items: capItems(items, maxItems, truncated, 'forms'),
    };
  }

  if (include.has('tables')) {
    const items = doc.structure.tables.map((table) => {
      const tableDesc = descendants(table, children);
      const rows = tableDesc.filter((entry) => entry.role === 'TR');
      const headerCells = tableDesc.filter((entry) => entry.role === 'TH');
      const dataCells = tableDesc.filter((entry) => entry.role === 'TD');
      let maxColumns = 0;
      for (const row of rows) {
        const cells = (children.get(row.id) || []).filter((kid) => kid.role === 'TH' || kid.role === 'TD');
        const width = cells.reduce((sum, cell) => sum + (Number(cell.attributes.colSpan) || 1), 0);
        if (width > maxColumns) maxColumns = width;
      }
      const hasScope = headerCells.some((cell) => Boolean(cell.attributes.scope));
      const hasHeadersId = headerCells.some((cell) => Boolean(cell.idValue))
        && dataCells.some((cell) => cell.attributes.headers && cell.attributes.headers.length > 0);
      const headersSample = headerCells
        .map((cell) => elementText(cell, doc, children).slice(0, 80))
        .filter(Boolean)
        .slice(0, 8);
      return {
        page: table.page ?? null,
        rows: rows.length,
        columns: maxColumns,
        headerCells: headerCells.length,
        dataCells: dataCells.length,
        hasScope,
        hasHeadersId,
        isLayout: String(table.attributes.owner || '').toLowerCase() === 'layout',
        headersSample,
      };
    });
    result.tables = {
      total: items.length,
      items: capItems(items, maxItems, truncated, 'tables'),
    };
  }

  if (include.has('links')) {
    const linkAnnots = doc.annotations.filter((annot) => annot.subtype === 'Link');
    const items = linkAnnots.map((annot) => ({
      page: annot.page ?? null,
      contents: normalizeText(annot.contents).slice(0, 200),
      hasStructParent: annot.structParent != null && doc.parentTree.byStructParent.has(String(annot.structParent)),
    }));
    result.links = {
      total: items.length,
      missingStructParent: items.filter((item) => !item.hasStructParent).length,
      missingContents: items.filter((item) => !item.contents).length,
      items: capItems(items, maxItems, truncated, 'links'),
    };
  }

  if (include.has('fonts')) {
    const items = doc.fonts.map((font) => ({
      base: font.base || '',
      subtype: font.subtype || '',
      encoding: font.encoding || '',
      embedded: Boolean(font.embedded),
      exemptFromEmbedding: Boolean(font.exemptFromEmbedding),
      toUnicode: Boolean(font.toUnicode),
      exemptFromToUnicode: Boolean(font.exemptFromToUnicode),
      toUnicodeInvalid: Boolean(font.toUnicodeInvalid),
    }));
    result.fonts = {
      total: items.length,
      unembedded: items.filter((font) => !font.embedded && !font.exemptFromEmbedding).length,
      missingToUnicode: items.filter((font) => !font.toUnicode && !font.exemptFromToUnicode).length,
      items: capItems(items, maxItems, truncated, 'fonts'),
    };
  }

  if (include.has('pages')) {
    const items = doc.pages.map((page) => ({
      number: page.number,
      chars: page.chars,
      untaggedChars: page.untaggedChars,
      images: page.images,
      untaggedImages: page.untaggedImages,
      annotations: page.annotations,
      tabs: page.tabs || '',
      kind: page.scanned ? 'scanned' : page.blank ? 'blank' : page.sparse ? 'sparse' : 'text',
    }));
    result.pages = {
      total: items.length,
      scanned: items.filter((page) => page.kind === 'scanned').length,
      blank: items.filter((page) => page.kind === 'blank').length,
      sparse: items.filter((page) => page.kind === 'sparse').length,
      items: capItems(items, maxItems, truncated, 'pages'),
    };
  }

  return result;
}

export function toInspectMarkdown(result) {
  const lines = [`# PDF structure inspection — ${result.file.name}`, ''];
  const trunc = result.truncated || {};

  if (result.metadata) {
    const m = result.metadata;
    lines.push('## Metadata', '');
    lines.push('| Field | Value |', '|---|---|');
    lines.push(`| Pages | ${m.pageCount} |`);
    lines.push(`| Title | ${mdCell(m.title || 'Missing')} |`);
    lines.push(`| XMP dc:title | ${mdCell(m.xmpTitle || 'Missing')} |`);
    lines.push(`| Language | ${mdCell(m.language || 'Missing')} |`);
    lines.push(`| Tagged / Marked / ParentTree | ${m.tagged ? 'yes' : 'no'} / ${m.marked ? 'yes' : 'no'} / ${m.parentTree ? 'yes' : 'no'} |`);
    lines.push(`| DisplayDocTitle | ${m.displayDocTitle ? 'yes' : 'no'} |`);
    lines.push(`| PDF/UA claim | ${m.pdfuaClaim ? `yes${m.pdfuaPart ? ` (Part ${m.pdfuaPart})` : ''}` : 'no'} |`);
    lines.push(`| Header version | ${mdCell(m.headerVersion || 'Missing')} |`);
    lines.push(`| Encrypted | ${m.encrypted ? `yes (a11y extraction: ${m.accessibilityExtraction})` : 'no'} |`);
    lines.push('');
  }

  if (result.headings) {
    lines.push(`## Headings (${result.headings.total})`, '');
    if (!result.headings.items.length) lines.push('No headings found.');
    else {
      for (const h of result.headings.items) {
        const level = h.role === 'H' ? 1 : Number(h.role.slice(1));
        lines.push(`${'  '.repeat(Math.max(0, level - 1))}- **${h.role}** (p.${h.page ?? '?'}) ${h.text || '_(empty)_'}`);
      }
      if (trunc.headings) lines.push(`- _…${trunc.headings} more headings omitted._`);
    }
    lines.push('');
  }

  if (result.outline) {
    lines.push(`## Bookmarks / outline (${result.outline.total})`, '');
    if (!result.outline.items.length) lines.push('No bookmarks found.');
    else {
      for (const item of result.outline.items) {
        lines.push(`${'  '.repeat(Math.max(0, item.depth - 1))}- ${item.title || '_(empty)_'}`);
      }
      if (trunc.outline) lines.push(`- _…${trunc.outline} more bookmark entries omitted._`);
    }
    lines.push('');
  }

  if (result.figures) {
    lines.push(`## Figures (${result.figures.total}, ${result.figures.missingAlt} missing alt)`, '');
    if (!result.figures.items.length) lines.push('No Figure or Formula structure elements found.');
    else {
      lines.push('| Role | Page | Alt / ActualText |', '|---|---:|---|');
      for (const fig of result.figures.items) {
        const text = fig.alt || fig.actualText || (fig.hasAlt || fig.hasActualText ? '_(empty)_' : '**MISSING**');
        lines.push(`| ${fig.role} | ${fig.page ?? '—'} | ${mdCell(text)} |`);
      }
      if (trunc.figures) lines.push('', `_…${trunc.figures} more figures omitted._`);
    }
    lines.push('');
  }

  if (result.forms) {
    lines.push(`## Form fields (${result.forms.total}, ${result.forms.missingAccessibleName} missing accessible name)`, '');
    if (!result.forms.items.length) lines.push('No terminal AcroForm fields found.');
    else {
      lines.push('| Name | Type | Page | Tooltip (/TU) | Accessible name |', '|---|---|---:|---|---|');
      for (const field of result.forms.items) {
        lines.push(`| ${mdCell(field.fqName || field.name || '(unnamed)')} | ${mdCell(field.type || '—')} | ${field.page ?? '—'} | ${mdCell(field.tooltip || '—')} | ${field.hasAccessibleName ? 'yes' : 'no'} |`);
      }
      if (trunc.forms) lines.push('', `_…${trunc.forms} more form fields omitted._`);
    }
    lines.push('');
  }

  if (result.tables) {
    lines.push(`## Tables (${result.tables.total})`, '');
    if (!result.tables.items.length) lines.push('No Table structure elements found.');
    else {
      lines.push('| Page | Rows × Cols | TH / TD | Scope | Headers/ID | Layout | Sample headers |', '|---:|---|---|---|---|---|---|');
      for (const table of result.tables.items) {
        lines.push(`| ${table.page ?? '—'} | ${table.rows} × ${table.columns} | ${table.headerCells} / ${table.dataCells} | ${table.hasScope ? 'yes' : 'no'} | ${table.hasHeadersId ? 'yes' : 'no'} | ${table.isLayout ? 'yes' : 'no'} | ${mdCell(table.headersSample.join(', ') || '—')} |`);
      }
      if (trunc.tables) lines.push('', `_…${trunc.tables} more tables omitted._`);
    }
    lines.push('');
  }

  if (result.links) {
    lines.push(`## Links (${result.links.total}, ${result.links.missingStructParent} untagged, ${result.links.missingContents} missing /Contents)`, '');
    if (!result.links.items.length) lines.push('No Link annotations found.');
    else {
      lines.push('| Page | Tagged | /Contents |', '|---:|---|---|');
      for (const link of result.links.items) {
        lines.push(`| ${link.page ?? '—'} | ${link.hasStructParent ? 'yes' : 'no'} | ${mdCell(link.contents || '—')} |`);
      }
      if (trunc.links) lines.push('', `_…${trunc.links} more links omitted._`);
    }
    lines.push('');
  }

  if (result.fonts) {
    lines.push(`## Fonts (${result.fonts.total}, ${result.fonts.unembedded} unembedded, ${result.fonts.missingToUnicode} missing ToUnicode)`, '');
    if (!result.fonts.items.length) lines.push('No font resources found.');
    else {
      lines.push('| BaseFont | Subtype | Encoding | Embedded | ToUnicode |', '|---|---|---|---|---|');
      for (const font of result.fonts.items) {
        const emb = font.embedded ? 'yes' : font.exemptFromEmbedding ? 'exempt' : 'no';
        const tu = font.toUnicode ? (font.toUnicodeInvalid ? 'invalid' : 'yes') : font.exemptFromToUnicode ? 'exempt' : 'no';
        lines.push(`| ${mdCell(font.base || '(unnamed)')} | ${mdCell(font.subtype)} | ${mdCell(font.encoding || '—')} | ${emb} | ${tu} |`);
      }
      if (trunc.fonts) lines.push('', `_…${trunc.fonts} more fonts omitted._`);
    }
    lines.push('');
  }

  if (result.pages) {
    lines.push(`## Pages (${result.pages.total}: ${result.pages.scanned} scanned, ${result.pages.blank} blank, ${result.pages.sparse} sparse)`, '');
    lines.push('| Page | Kind | Chars | Untagged chars | Images | Untagged images | Annots | Tabs |', '|---:|---|---:|---:|---:|---:|---:|---|');
    for (const page of result.pages.items) {
      lines.push(`| ${page.number} | ${page.kind} | ${page.chars} | ${page.untaggedChars} | ${page.images} | ${page.untaggedImages} | ${page.annotations} | ${page.tabs || '—'} |`);
    }
    if (trunc.pages) lines.push('', `_…${trunc.pages} more pages omitted._`);
    lines.push('');
  }

  return lines.join('\n');
}
