import {escapeHtml} from '../html.js';
import {tokens} from '../tokens.js';

export function button(label, {tone = 'accent'} = {}) {
  return `<button style="background:${tokens[tone]};color:${tokens.surface};border-radius:${tokens.radius}">${escapeHtml(label)}</button>`;
}
