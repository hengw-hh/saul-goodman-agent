// Safe Markdown → DOM renderer.
// Never uses innerHTML: every piece of user/model text goes through createTextNode / textContent.
// Supports: headings, paragraphs, bold, italic, strike, inline code, fenced code, ul/ol lists,
// blockquotes, horizontal rules and http(s)/mailto links.

const SAFE_URL = /^(https?:|mailto:)/iu;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Inline tokens → appended to parent. */
export function renderInline(text, parent) {
  // Order matters: code first (its content is literal), then links, bold, italic, strike.
  const re = /(`+)([^`]+?)\1|\[([^\]\n]{1,300})\]\(((?:[^()\s]+|\([^()\s]*\)){1,200})\)|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|\*([^*\n]+?)\*|(?<![\w])_([^_\n]+?)_(?![\w])|(https?:\/\/[^\s<>()]{3,2000})/gu;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    if (m[2] !== undefined) {
      parent.append(el('code', 'md-code', m[2]));
    } else if (m[3] !== undefined) {
      appendLink(parent, m[3], m[4]);
    } else if (m[5] !== undefined || m[6] !== undefined) {
      const strong = el('strong');
      renderInline(m[5] ?? m[6], strong);
      parent.append(strong);
    } else if (m[7] !== undefined) {
      const s = el('del');
      renderInline(m[7], s);
      parent.append(s);
    } else if (m[8] !== undefined || m[9] !== undefined) {
      const em = el('em');
      renderInline(m[8] ?? m[9], em);
      parent.append(em);
    } else if (m[10] !== undefined) {
      appendLink(parent, m[10], m[10]);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function appendLink(parent, label, href) {
  if (!SAFE_URL.test(href.trim())) {
    parent.append(document.createTextNode(label));
    return;
  }
  const a = el('a', 'md-link', label);
  a.href = href.trim();
  a.target = '_blank';
  a.rel = 'noopener noreferrer nofollow';
  parent.append(a);
}

const RE_FENCE = /^\s{0,3}(```|~~~)\s*([\w+#.-]*)\s*$/u;
const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u;
const RE_HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/u;
const RE_QUOTE = /^\s{0,3}>\s?(.*)$/u;
const RE_UL = /^(\s*)[-*+]\s+(.*)$/u;
const RE_OL = /^(\s*)(\d{1,9})[.)]\s+(.*)$/u;

/**
 * Render markdown into a DocumentFragment.
 * @param {string} src
 * @param {{ onCopyCode?: (code: string) => void }} [opts]
 */
export function renderMarkdown(src, opts = {}) {
  const frag = document.createDocumentFragment();
  const lines = String(src ?? '').replace(/\r\n?/gu, '\n').split('\n');
  let i = 0;
  let para = [];

  const flushPara = () => {
    if (!para.length) return;
    const p = el('p');
    para.forEach((line, idx) => {
      if (idx) p.append(el('br'));
      renderInline(line, p);
    });
    frag.append(p);
    para = [];
  };

  while (i < lines.length) {
    const line = lines[i];

    const fence = line.match(RE_FENCE);
    if (fence) {
      flushPara();
      const marker = fence[1];
      const lang = fence[2];
      const body = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // skip closing fence (or EOF during streaming)
      frag.append(codeBlock(body.join('\n'), lang, opts));
      continue;
    }

    if (!line.trim()) {
      flushPara();
      i += 1;
      continue;
    }

    const h = line.match(RE_HEADING);
    if (h) {
      flushPara();
      const node = el(`h${Math.min(Math.max(h[1].length, 2) + 1, 6)}`, 'md-h');
      renderInline(h[2], node);
      frag.append(node);
      i += 1;
      continue;
    }

    if (RE_HR.test(line)) {
      flushPara();
      frag.append(el('hr', 'md-hr'));
      i += 1;
      continue;
    }

    if (RE_QUOTE.test(line)) {
      flushPara();
      const inner = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) {
        inner.push(lines[i].match(RE_QUOTE)[1]);
        i += 1;
      }
      const bq = el('blockquote', 'md-quote');
      bq.append(renderMarkdown(inner.join('\n'), opts));
      frag.append(bq);
      continue;
    }

    if (RE_UL.test(line) || RE_OL.test(line)) {
      flushPara();
      const ordered = RE_OL.test(line);
      const list = el(ordered ? 'ol' : 'ul', 'md-list');
      if (ordered) {
        const start = Number(line.match(RE_OL)[2]);
        if (start !== 1) list.start = start;
      }
      const baseIndent = line.match(/^\s*/u)[0].length;
      let current = null;
      while (i < lines.length) {
        const l = lines[i];
        const indent = l.match(/^\s*/u)[0].length;
        const m = indent <= baseIndent + 1 ? (ordered ? l.match(RE_OL) : l.match(RE_UL)) : null;
        if (m) {
          current = el('li');
          const content = ordered ? m[3] : m[2];
          const task = content.match(/^\[( |x|X)\]\s+(.*)$/u);
          if (task) {
            current.className = 'md-task';
            current.append(el('span', `md-check${task[1].trim() ? ' is-done' : ''}`, task[1].trim() ? '☑' : '☐'));
            renderInline(` ${task[2]}`, current);
          } else {
            renderInline(content, current);
          }
          list.append(current);
          i += 1;
        } else if (current && !l.trim() && (ordered ? RE_OL : RE_UL).test(lines[i + 1] ?? '')) {
          i += 1; // loose list: blank line between items
        } else if (current && l.trim() && indent > baseIndent + 1) {
          // Nested block (sub-list, continuation paragraph, code) belonging to this item.
          const block = [];
          while (i < lines.length) {
            const s = lines[i];
            const si = s.match(/^\s*/u)[0].length;
            if (s.trim() && si <= baseIndent + 1) break;
            if (!s.trim() && !(lines[i + 1] ?? '').match(new RegExp(`^\\s{${baseIndent + 2},}\\S`, 'u'))) break;
            block.push(s);
            i += 1;
          }
          const minIndent = Math.min(...block.filter((s) => s.trim()).map((s) => s.match(/^\s*/u)[0].length));
          current.append(renderMarkdown(block.map((s) => s.slice(minIndent)).join('\n'), opts));
        } else {
          break;
        }
      }
      frag.append(list);
      continue;
    }

    para.push(line);
    i += 1;
  }
  flushPara();
  return frag;
}

function codeBlock(code, lang, opts) {
  const wrap = el('figure', 'md-pre');
  const bar = el('figcaption', 'md-pre__bar');
  bar.append(el('span', 'md-pre__lang', lang ? lang.toUpperCase() : 'EXHIBIT'));
  const btn = el('button', 'md-pre__copy', '复制');
  btn.type = 'button';
  btn.addEventListener('click', () => opts.onCopyCode?.(code));
  bar.append(btn);
  const pre = el('pre');
  pre.append(el('code', lang ? `lang-${lang.replace(/[^\w-]/gu, '')}` : '', code));
  wrap.append(bar, pre);
  return wrap;
}
