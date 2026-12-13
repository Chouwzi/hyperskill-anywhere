const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  minus: '−',
  plusmn: '±',
  le: '≤',
  ge: '≥',
  ne: '≠',
  larr: '←',
  rarr: '→',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isNaN(code) ? match : String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[entity] ?? match;
  });
}

interface HtmlNode {
  type: 'text' | 'element';
  text?: string;
  tag?: string;
  attrs?: Record<string, string>;
  children?: HtmlNode[];
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function parseAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function parseHtmlTree(html: string): HtmlNode[] {
  // Strip comments, <script>, and <style> blocks upfront
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  const root: HtmlNode = { type: 'element', tag: 'root', attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];

  const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*?)?\/?>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      const text = cleaned.slice(lastIndex, match.index);
      stack[stack.length - 1].children!.push({ type: 'text', text });
    }
    lastIndex = tokenRe.lastIndex;

    const full = match[0];
    const tag = match[1].toLowerCase();
    const attrStr = match[2] ?? '';
    const isClosing = full.startsWith('</');
    const isSelfClosing = full.endsWith('/>') || VOID_TAGS.has(tag);

    if (isClosing) {
      // Pop up to matching open tag if present on stack
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
    } else {
      const el: HtmlNode = {
        type: 'element',
        tag,
        attrs: parseAttributes(attrStr),
        children: [],
      };
      stack[stack.length - 1].children!.push(el);
      if (!isSelfClosing) {
        stack.push(el);
      }
    }
  }

  if (lastIndex < cleaned.length) {
    stack[stack.length - 1].children!.push({
      type: 'text',
      text: cleaned.slice(lastIndex),
    });
  }

  return root.children ?? [];
}

function extractRawText(nodes: HtmlNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      out += decodeHtmlEntities(node.text ?? '');
    } else if (node.tag === 'br') {
      out += '\n';
    } else if (node.children) {
      out += extractRawText(node.children);
    }
  }
  return out;
}

interface RenderContext {
  inPre: boolean;
  listDepth: number;
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ');
}

function renderInlineChildren(nodes: HtmlNode[], ctx: RenderContext): string {
  return nodes.map((n) => renderNode(n, ctx)).join('');
}

function detectCodeLanguage(el: HtmlNode): string {
  const cls = el.attrs?.class ?? '';
  const m = cls.match(/(?:language-|lang-)([a-zA-Z0-9+#._-]+)/);
  if (m) return m[1].toLowerCase();
  const childCode = el.children?.find((c) => c.type === 'element' && c.tag === 'code');
  if (childCode) {
    const childCls = childCode.attrs?.class ?? '';
    const cm = childCls.match(/(?:language-|lang-)([a-zA-Z0-9+#._-]+)/);
    if (cm) return cm[1].toLowerCase();
  }
  return '';
}

function renderTable(tableNode: HtmlNode, ctx: RenderContext): string {
  const rows: string[][] = [];
  let hasHeaderRow = false;

  const collectRows = (nodes: HtmlNode[], inThead: boolean): void => {
    for (const node of nodes) {
      if (node.type !== 'element') continue;
      if (node.tag === 'thead') {
        collectRows(node.children ?? [], true);
      } else if (node.tag === 'tbody' || node.tag === 'tfoot') {
        collectRows(node.children ?? [], false);
      } else if (node.tag === 'tr') {
        const cells: string[] = [];
        let rowHasTh = inThead;
        for (const child of node.children ?? []) {
          if (child.type === 'element' && (child.tag === 'th' || child.tag === 'td')) {
            if (child.tag === 'th') rowHasTh = true;
            const cellText = renderInlineChildren(child.children ?? [], ctx)
              .replace(/\n+/g, ' ')
              .replace(/\|/g, '\\|')
              .trim();
            cells.push(cellText);
          }
        }
        if (cells.length > 0) {
          if (rows.length === 0 && rowHasTh) hasHeaderRow = true;
          rows.push(cells);
        }
      }
    }
  };

  collectRows(tableNode.children ?? [], false);
  if (rows.length === 0) return '';

  const colCount = Math.max(...rows.map((r) => r.length));
  const padRow = (r: string[]): string[] => {
    const copy = [...r];
    while (copy.length < colCount) copy.push('');
    return copy;
  };

  const lines: string[] = [];
  const header = padRow(hasHeaderRow ? rows[0] : new Array(colCount).fill(''));
  const bodyRows = hasHeaderRow ? rows.slice(1) : rows;
  lines.push(`| ${header.join(' | ')} |`);
  lines.push(`| ${new Array(colCount).fill('---').join(' | ')} |`);
  for (const r of bodyRows) {
    lines.push(`| ${padRow(r).join(' | ')} |`);
  }
  return `\n\n${lines.join('\n')}\n\n`;
}

function renderList(listNode: HtmlNode, ordered: boolean, ctx: RenderContext): string {
  const indent = '  '.repeat(ctx.listDepth);
  const nextCtx: RenderContext = { ...ctx, listDepth: ctx.listDepth + 1 };
  let itemNum = Number.parseInt(listNode.attrs?.start ?? '1', 10) || 1;
  const lines: string[] = [];

  for (const child of listNode.children ?? []) {
    if (child.type !== 'element' || child.tag !== 'li') continue;
    const prefix = ordered ? `${indent}${itemNum++}. ` : `${indent}- `;
    const rawContent = renderInlineChildren(child.children ?? [], nextCtx).trim();
    const contentLines = rawContent.split('\n');
    const firstLine = contentLines[0] ?? '';
    lines.push(`${prefix}${firstLine}`);
    for (let i = 1; i < contentLines.length; i++) {
      const line = contentLines[i];
      if (line.trim().length === 0) {
        lines.push('');
      } else if (/^\s*([-*]|\d+\.)\s/.test(line)) {
        lines.push(line);
      } else {
        lines.push(`${indent}  ${line}`);
      }
    }
  }

  const joined = lines.join('\n');
  return ctx.listDepth === 0 ? `\n\n${joined}\n\n` : `\n${joined}`;
}

function renderNode(node: HtmlNode, ctx: RenderContext): string {
  if (node.type === 'text') {
    const decoded = decodeHtmlEntities(node.text ?? '');
    return ctx.inPre ? decoded : collapseInlineWhitespace(decoded);
  }

  const tag = node.tag ?? '';
  const children = node.children ?? [];

  switch (tag) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number.parseInt(tag[1], 10);
      const text = renderInlineChildren(children, ctx).trim();
      return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
    }
    case 'p': {
      const text = renderInlineChildren(children, ctx).trim();
      return text ? `\n\n${text}\n\n` : '';
    }
    case 'br':
      return '\n';
    case 'hr':
      return '\n\n---\n\n';
    case 'strong':
    case 'b': {
      const text = renderInlineChildren(children, ctx).trim();
      return text ? `**${text}**` : '';
    }
    case 'em':
    case 'i': {
      const text = renderInlineChildren(children, ctx).trim();
      return text ? `*${text}*` : '';
    }
    case 'del':
    case 's':
    case 'strike': {
      const text = renderInlineChildren(children, ctx).trim();
      return text ? `~~${text}~~` : '';
    }
    case 'code': {
      if (ctx.inPre) {
        return extractRawText(children);
      }
      const raw = extractRawText(children).replace(/\r?\n/g, ' ').trim();
      if (!raw) return '';
      const fence = raw.includes('`') ? '``' : '`';
      const pad = raw.startsWith('`') || raw.endsWith('`') ? ' ' : '';
      return `${fence}${pad}${raw}${pad}${fence}`;
    }
    case 'pre': {
      const lang = detectCodeLanguage(node);
      const raw = extractRawText(children).replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      const fence = raw.includes('```') ? '~~~~' : '```';
      return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
    }
    case 'a': {
      const href = node.attrs?.href?.trim() ?? '';
      const label = renderInlineChildren(children, ctx).trim();
      if (!href) return label;
      if (!label || label === href) return `<${href}>`;
      return `[${label}](${href})`;
    }
    case 'img': {
      const src = node.attrs?.src?.trim() ?? '';
      const alt = node.attrs?.alt?.trim() ?? '';
      if (!src) return alt;
      return `![${alt}](${src})`;
    }
    case 'blockquote': {
      const inner = renderInlineChildren(children, ctx).trim();
      if (!inner) return '';
      const quoted = inner
        .split('\n')
        .map((line) => (line.trim().length > 0 ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${quoted}\n\n`;
    }
    case 'ul':
      return renderList(node, false, ctx);
    case 'ol':
      return renderList(node, true, ctx);
    case 'table':
      return renderTable(node, ctx);
    case 'div':
    case 'section':
    case 'article':
    case 'main':
    case 'header':
    case 'footer': {
      const inner = renderInlineChildren(children, ctx).trim();
      return inner ? `\n\n${inner}\n\n` : '';
    }
    default:
      return renderInlineChildren(children, ctx);
  }
}

/**
 * Clean zero-dependency HTML-to-Markdown converter tailored for Hyperskill `task.html` files.
 */
export function htmlToMarkdown(html: string): string {
  if (!html || html.trim().length === 0) return '';
  const tree = parseHtmlTree(html);
  const raw = renderInlineChildren(tree, { inPre: false, listDepth: 0 });
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
