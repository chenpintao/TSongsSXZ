'use strict';

const katex = require('katex');
const { marked } = require('marked');
const sanitizeHtml = require('sanitize-html');

marked.setOptions({
  gfm: true,
  breaks: true,
  headerIds: false,
  mangle: false,
});

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'b', 'em', 'i', 'del', 's', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'a', 'img',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span', 'div', 'sup', 'sub',
  'math', 'semantics', 'annotation', 'mrow', 'mi', 'mo', 'mn', 'ms', 'mtext',
  'mspace', 'msup', 'msub', 'msubsup', 'mfrac', 'msqrt', 'mroot', 'mtable',
  'mtr', 'mtd', 'munder', 'mover', 'munderover', 'menclose', 'mpadded',
  'mphantom', 'mglyph', 'svg', 'path', 'line', 'g', 'defs', 'marker',
  'polyline', 'polygon', 'rect', 'circle', 'use',
];

const ALLOWED_ATTRS = {
  a: ['href', 'title', 'target', 'rel'],
  img: ['src', 'alt', 'title', 'width', 'height', 'loading', 'referrerpolicy'],
  code: ['class'],
  span: ['class', 'style', 'aria-hidden'],
  div: ['class', 'style'],
  math: ['xmlns', 'display'],
  annotation: ['encoding'],
  svg: ['xmlns', 'width', 'height', 'viewbox', 'style', 'aria-hidden'],
  path: ['d', 'fill', 'stroke', 'stroke-width'],
  line: ['x1', 'y1', 'x2', 'y2', 'stroke', 'stroke-width'],
  rect: ['x', 'y', 'width', 'height', 'fill', 'stroke'],
  circle: ['cx', 'cy', 'r', 'fill', 'stroke'],
  use: ['href', 'xlink:href'],
  '*': ['class', 'style', 'aria-hidden', 'aria-label'],
};

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeMath(tex, displayMode) {
  try {
    return katex.renderToString(String(tex || ''), {
      displayMode: Boolean(displayMode),
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
      maxSize: 40,
      maxExpand: 2000,
    });
  } catch {
    return `<code>${escapeHtml(tex)}</code>`;
  }
}

/**
 * 提取代码块/行内代码和 LaTeX，避免 Markdown 破坏数学公式，也避免在代码里误识别公式。
 * 数学公式在 Markdown 解析前渲染为占位符，解析后再替换，保证 KaTeX 的 HTML 不被 marked 改写。
 */
function protectAndRenderMath(source) {
  const text = String(source ?? '');
  const code = [];
  const math = [];
  let work = text;

  // 围栏代码块
  work = work.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (block) => {
    const token = `@@TSCODE${code.length}@@`;
    code.push({ token, block });
    return token;
  });

  // 行内代码
  work = work.replace(/`[^`\n]+`/g, (block) => {
    const token = `@@TSCODE${code.length}@@`;
    code.push({ token, block });
    return token;
  });

  // 块级公式 $$...$$ 与 \[...\]
  work = work.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => {
    const token = `@@TSMATH${math.length}@@`;
    math.push({ token, html: safeMath(tex, true) });
    return `\n\n${token}\n\n`;
  });
  work = work.replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => {
    const token = `@@TSMATH${math.length}@@`;
    math.push({ token, html: safeMath(tex, true) });
    return `\n\n${token}\n\n`;
  });

  // 行内公式 $...$ 与 \(...\)
  work = work.replace(/\$([^$\n]+?)\$/g, (full, tex) => {
    if (!tex.trim()) return full;
    const token = `@@TSMATH${math.length}@@`;
    math.push({ token, html: safeMath(tex, false) });
    return token;
  });
  work = work.replace(/\\\(([\s\S]+?)\\\)/g, (_, tex) => {
    const token = `@@TSMATH${math.length}@@`;
    math.push({ token, html: safeMath(tex, false) });
    return token;
  });

  // 还原代码块，交给 marked 正常处理
  for (const item of code) work = work.split(item.token).join(item.block);
  return { work, math };
}

function renderMarkdown(source) {
  const { work, math } = protectAndRenderMath(source);
  let html;
  try {
    html = marked.parse(work);
  } catch {
    html = `<p>${escapeHtml(work)}</p>`;
  }
  // 占位符可能被包进 <p>，直接字符串替换即可。
  for (const item of math) html = html.split(item.token).join(item.html);

  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRS,
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: { img: ['http', 'https'] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (tagName, attribs) => {
        const href = String(attribs.href || '');
        if (!/^(https?:\/\/|mailto:)/i.test(href)) {
          return { tagName: 'span', attribs: {} };
        }
        return {
          tagName: 'a',
          attribs: {
            href,
            title: attribs.title || '',
            target: '_blank',
            rel: 'noopener noreferrer nofollow',
          },
        };
      },
      img: (tagName, attribs) => ({
        tagName: 'img',
        attribs: {
          src: String(attribs.src || ''),
          alt: attribs.alt || '',
          loading: 'lazy',
          referrerpolicy: 'no-referrer',
        },
      }),
    },
    exclusiveFilter: (frame) => frame.tag === 'img' && !/^https?:\/\//i.test(frame.attribs.src || ''),
  });
}

function plainText(source, max = 120) {
  const text = String(source ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$[^$\n]+?\$/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

module.exports = { renderMarkdown, plainText, escapeHtml };
