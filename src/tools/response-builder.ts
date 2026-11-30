/**
 * Response Builder
 *
 * Common utility for building consistent XML responses across all browser tools.
 * - State tools return `<state>...</state>` (via StateManager)
 * - Data tools return `<result type="...">...</result>` (via builders here)
 */

import type { NodeState, SnapshotTruncation } from '../snapshot/snapshot.types.js';
import type { NodeDetails } from './tool-schemas.js';
import { escapeXml, xmlAttr } from '../lib/text-utils.js';

// ============================================================================
// Result Response Builders (for data/query tools)
// ============================================================================

/**
 * Page metadata for list_pages response.
 */
export interface PageInfo {
  page_id: string;
  url: string;
  title: string;
}

/**
 * Build XML response for list_pages tool.
 *
 * @param pages - Array of page metadata
 * @returns XML result string
 */
export function buildListPagesResponse(pages: PageInfo[]): string {
  const pageLines = pages.map(
    (page) =>
      `    <page page_id="${escapeXml(page.page_id)}" url="${escapeXml(page.url)}" title="${escapeXml(page.title)}" />`
  );

  return `<result type="list_pages" status="success">
  <pages count="${pages.length}">
${pageLines.join('\n')}
  </pages>
</result>`;
}

/**
 * Build XML response for close_page tool.
 *
 * @param pageId - The page ID that was closed
 * @returns XML result string
 */
export function buildClosePageResponse(pageId: string): string {
  return `<result type="close_page" status="success">
  <closed page_id="${escapeXml(pageId)}" />
</result>`;
}

/**
 * Match item from find_elements query.
 */
export interface FindElementsMatch {
  /** Stable element ID for use with action tools */
  eid: string;
  kind: string;
  label: string;
  selector: string;
  region: string;
  /** Element state (visible, enabled, checked, etc.) */
  state?: NodeState;
  attributes?: Record<string, string>;
}

/**
 * Recovery hint for a zero-match find on a truncated snapshot.
 *
 * The cap slices in DOM order, so scrolling only helps when the page
 * renders content on scroll (virtualized lists); otherwise the agent has to
 * leave snapshot/find.
 */
export const FIND_TRUNCATION_HINT =
  'Target may be past the node cap, so snapshot and find cannot see it. If the page renders content as you scroll, scroll to it and retry; otherwise use read_page, or screenshot plus coordinates.';

/**
 * Build XML response for find_elements tool.
 *
 * @param pageId - The page ID
 * @param snapshotId - The snapshot ID
 * @param matches - Array of matched elements
 * @param truncation - Node-cap truncation counts, when the snapshot was truncated
 * @returns XML result string
 */
export function buildFindElementsResponse(
  pageId: string,
  snapshotId: string,
  matches: FindElementsMatch[],
  truncation?: SnapshotTruncation
): string {
  const lines: string[] = [];

  lines.push(
    `<result type="find" page_id="${escapeXml(pageId)}" snapshot_id="${escapeXml(snapshotId)}" count="${matches.length}">`
  );

  // Zero matches on a truncated snapshot: the target may exist past the node cap
  if (matches.length === 0 && truncation) {
    lines.push(
      `  <truncated kept="${truncation.kept}" total="${truncation.total}" hint="${escapeXml(FIND_TRUNCATION_HINT)}" />`
    );
  }

  for (const m of matches) {
    const attrs: string[] = [
      `eid="${escapeXml(m.eid)}"`,
      `kind="${escapeXml(m.kind)}"`,
      `label="${escapeXml(m.label)}"`,
      `region="${escapeXml(m.region)}"`,
    ];

    // Add selector if present
    if (m.selector) {
      attrs.push(`selector="${escapeXml(m.selector)}"`);
    }

    // Add state flags
    if (m.state) {
      if (m.state.visible !== undefined)
        attrs.push(`visible="${m.state.visible ? 'true' : 'false'}"`);
      if (m.state.enabled !== undefined)
        attrs.push(`enabled="${m.state.enabled ? 'true' : 'false'}"`);
      if (m.state.checked)
        attrs.push(`checked="${m.state.checked === 'mixed' ? 'mixed' : 'true'}"`);
      if (m.state.expanded) attrs.push(`expanded="true"`);
      if (m.state.selected) attrs.push(`selected="true"`);
      if (m.state.pressed) attrs.push(`pressed="true"`);
      if (m.state.focused) attrs.push(`focused="true"`);
    }

    // Add common attributes
    if (m.attributes) {
      if (m.attributes.input_type) attrs.push(`type="${escapeXml(m.attributes.input_type)}"`);
      if (m.attributes.href) attrs.push(`href="${escapeXml(m.attributes.href)}"`);
      if (m.attributes.placeholder)
        attrs.push(`placeholder="${escapeXml(m.attributes.placeholder)}"`);
      if (m.attributes.value) attrs.push(`val="${escapeXml(m.attributes.value)}"`);
    }

    lines.push(`  <match ${attrs.join(' ')} />`);
  }

  lines.push(`</result>`);

  return lines.join('\n');
}

/**
 * Article metadata for read_page response.
 */
export interface ReadPageArticle {
  title: string;
  byline: string | null;
  excerpt: string | null;
  siteName: string | null;
  lang: string | null;
  textContent: string;
  length: number;
}

/**
 * Build XML response for read_page tool.
 *
 * @param article - Extracted article metadata and content
 * @returns XML result string
 */
export function buildReadPageResponse(article: ReadPageArticle): string {
  const metaAttrs: string[] = [xmlAttr('title', article.title)];
  if (article.byline) metaAttrs.push(xmlAttr('byline', article.byline));
  if (article.excerpt) metaAttrs.push(xmlAttr('excerpt', article.excerpt));
  if (article.siteName) metaAttrs.push(xmlAttr('site_name', article.siteName));
  if (article.lang) metaAttrs.push(xmlAttr('lang', article.lang));

  const lines: string[] = [];
  lines.push('<result type="read_page">');
  lines.push(`  <metadata ${metaAttrs.join(' ')} />`);
  lines.push(`  <content length="${article.length}">`);
  lines.push(escapeXml(article.textContent.trim()));
  lines.push('  </content>');
  lines.push('</result>');

  return lines.join('\n');
}

/**
 * Build XML response for get_element_details tool.
 *
 * Optimized format with flattened attributes, label as content, and no wrapper elements.
 * Location and layout are root attributes; state only includes non-defaults.
 *
 * @param _pageId - The page ID (unused - agent knows context)
 * @param _snapshotId - The snapshot ID (unused - agent knows context)
 * @param node - The node details
 * @returns XML result string
 */
export function buildGetElementDetailsResponse(
  _pageId: string,
  _snapshotId: string,
  node: NodeDetails
): string {
  const lines: string[] = [];

  // Build root <node> attributes with flattened where/layout
  const attrs: string[] = [
    `eid="${escapeXml(node.eid)}"`,
    `kind="${escapeXml(node.kind)}"`,
    `region="${escapeXml(node.where.region)}"`,
  ];

  // Location (flattened from <where>)
  if (node.where.group_id) attrs.push(`group="${escapeXml(node.where.group_id)}"`);
  if (node.where.group_path) attrs.push(`path="${escapeXml(node.where.group_path.join('/'))}"`);
  if (node.where.heading_context) attrs.push(`heading="${escapeXml(node.where.heading_context)}"`);

  // Layout (flattened)
  attrs.push(`x="${node.layout.bbox.x}"`);
  attrs.push(`y="${node.layout.bbox.y}"`);
  attrs.push(`w="${node.layout.bbox.w}"`);
  attrs.push(`h="${node.layout.bbox.h}"`);
  if (node.layout.display) attrs.push(`display="${escapeXml(node.layout.display)}"`);
  if (node.layout.screen_zone) attrs.push(`zone="${escapeXml(node.layout.screen_zone)}"`);

  // State flags - only include non-defaults
  if (node.state) {
    if (node.state.visible === false) attrs.push('visible="false"');
    if (node.state.enabled === false) attrs.push('enabled="false"');
    if (node.state.checked)
      attrs.push(`checked="${node.state.checked === 'mixed' ? 'mixed' : 'true'}"`);
    if (node.state.expanded) attrs.push('expanded="true"');
    if (node.state.selected) attrs.push('selected="true"');
    if (node.state.pressed) attrs.push('pressed="true"');
    if (node.state.focused) attrs.push('focused="true"');
    if (node.state.required) attrs.push('required="true"');
    if (node.state.invalid) attrs.push('invalid="true"');
    if (node.state.readonly) attrs.push('readonly="true"');
  }

  // Build optional child elements
  const children: string[] = [];

  if (node.find?.primary) {
    const selectorAttrs = [xmlAttr('primary', node.find.primary)];
    if (node.find.alternates && node.find.alternates.length > 0) {
      selectorAttrs.push(xmlAttr('alternates', node.find.alternates.join(';')));
    }
    children.push(`  <selector ${selectorAttrs.join(' ')} />`);
  }

  if (node.attributes) {
    const attrPairs: string[] = [];
    for (const [key, value] of Object.entries(node.attributes)) {
      if (value !== undefined) {
        attrPairs.push(`${escapeXml(key)}="${escapeXml(String(value))}"`);
      }
    }
    if (attrPairs.length > 0) {
      children.push(`  <attrs ${attrPairs.join(' ')} />`);
    }
  }

  const nodeOpen = `<node ${attrs.join(' ')}>${escapeXml(node.label)}`;
  if (children.length > 0) {
    lines.push(nodeOpen);
    lines.push(...children);
    lines.push('</node>');
  } else {
    lines.push(`${nodeOpen}</node>`);
  }

  return lines.join('\n');
}
