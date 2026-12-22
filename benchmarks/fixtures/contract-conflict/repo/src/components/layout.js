import {escapeHtml} from '../html.js';
import {tokens} from '../tokens.js';

export function layout(title, body) {
  return `<main style="background:${tokens.surface};color:${tokens.text}"><h1>${escapeHtml(title)}</h1>${body}</main>`;
}
