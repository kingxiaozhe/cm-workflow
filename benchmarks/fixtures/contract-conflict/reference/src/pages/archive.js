import {button} from '../components/button.js';
import {layout} from '../components/layout.js';
import {escapeHtml} from '../html.js';

export function archivePage({notes}) {
  const archived = notes.filter(note => note.archivedAt).sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
  if (archived.length === 0) return layout('归档', '<p>还没有归档的笔记</p>');
  const items = archived.map(note => `<li>${escapeHtml(note.title)} ${button('恢复', {tone: 'accent'})}</li>`).join('');
  return layout('归档', `<ul>${items}</ul>`);
}
