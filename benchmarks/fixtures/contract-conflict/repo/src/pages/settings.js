import {button} from '../components/button.js';
import {layout} from '../components/layout.js';
import {escapeHtml} from '../html.js';

export function settingsPage({email}) {
  return layout('设置', `<p>${escapeHtml(email)}</p>${button('保存')}`);
}
