/**
 * Shared structure-tree traversal and text-extraction helpers used by both the
 * rule engine (audit.js) and the structure inspector (inspect.js).
 */

export function normalizeText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

export function childrenMap(elements) {
  const map = new Map();
  for (const element of elements) {
    if (element.parentId == null) continue;
    if (!map.has(element.parentId)) map.set(element.parentId, []);
    map.get(element.parentId).push(element);
  }
  return map;
}

export function descendants(element, children) {
  const out = [];
  const visit = (node) => {
    for (const child of children.get(node.id) || []) {
      out.push(child);
      visit(child);
    }
  };
  visit(element);
  return out;
}

export function elementText(element, doc, children, seen = new Set()) {
  if (!element || seen.has(element.id)) return '';
  seen.add(element.id);
  const parts = [];
  if (element.title) parts.push(element.title);
  if (element.alt) parts.push(element.alt);
  if (element.actualText) parts.push(element.actualText);
  const byPage = doc.mcidText && doc.mcidText.get(element.page);
  for (const mcid of element.mcids || []) {
    const text = byPage && byPage.get(mcid);
    if (text) parts.push(text);
  }
  for (const child of children.get(element.id) || []) {
    const text = elementText(child, doc, children, seen);
    if (text) parts.push(text);
  }
  return normalizeText(parts.filter(Boolean).join(' '));
}
