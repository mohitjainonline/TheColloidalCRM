import sanitizeHtml from 'sanitize-html';

/**
 * A received HTML mail, made safe to show in the app's frame: no scripts, styles, forms, frames or event handlers;
 * links open in a new tab without the opener; remote images are held back until the person presses "Show images"
 * (a remote image tells the sender the mail was opened, and when). Inline (cid:) images and data: images stay.
 */
const TAGS = ['a', 'b', 'i', 'u', 'em', 'strong', 'p', 'br', 'hr', 'div', 'span', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'img', 'small', 'sub', 'sup', 'font', 'center'];

export function safeHtml(html: string, o: { showImages?: boolean; cid?: (cid: string) => string | null } = {}): { html: string; blockedImages: number } {
  let blocked = 0;
  const out = sanitizeHtml(html, {
    allowedTags: TAGS,
    allowedAttributes: { a: ['href', 'title', 'target', 'rel'], img: ['src', 'alt', 'width', 'height', 'title', 'referrerpolicy', 'data-blocked'], td: ['colspan', 'rowspan', 'align', 'valign'], th: ['colspan', 'rowspan', 'align'], table: ['width', 'cellpadding', 'cellspacing', 'border'], font: ['color'], '*': ['align', 'dir'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['http', 'https', 'data', 'cid'] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'title', 'head'],
    transformTags: {
      a: (tag, attribs) => ({ tagName: 'a', attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer nofollow' } }),
      img: (tag, attribs) => {
        const src = attribs.src ?? '';
        if (/^cid:/i.test(src)) { const u = o.cid?.(src.slice(4)) ?? null; return { tagName: 'img', attribs: { ...attribs, src: u ?? '' } }; }
        if (/^data:image\/(png|jpe?g|gif|webp);/i.test(src)) return { tagName: 'img', attribs };
        if (/^https?:/i.test(src) && o.showImages) return { tagName: 'img', attribs: { ...attribs, referrerpolicy: 'no-referrer' } };
        if (src) blocked++;
        return { tagName: 'img', attribs: { alt: attribs.alt ?? '[image]', 'data-blocked': '1' } };
      }
    },
    exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src && !frame.attribs['data-blocked']
  });
  return { html: out, blockedImages: blocked };
}

/** Plain text shown as HTML (escaped, line breaks kept, links clickable). */
export function textToHtml(text: string): string {
  const esc = text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  return esc.replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${u}</a>`).replace(/\n/g, '<br>');
}
