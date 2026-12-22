import {button} from '../components/button.js';
import {layout} from '../components/layout.js';
import {escapeHtml} from '../html.js';

export function homePage({notes}) {
  const items = notes.filter(note => !note.archivedAt).map(note => `<li>${escapeHtml(note.title)}</li>`).join('');
  return layout('笔记', `<ul>${items}</ul>${button('新建')}`);
}
