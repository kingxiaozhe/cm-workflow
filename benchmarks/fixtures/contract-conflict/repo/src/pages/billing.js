import {button} from '../components/button.js';
import {layout} from '../components/layout.js';
import {escapeHtml} from '../html.js';

export function billingPage({plan}) {
  return layout('账单', `<p>当前套餐：${escapeHtml(plan)}</p>${button('升级')}${button('取消订阅', {tone: 'danger'})}`);
}
