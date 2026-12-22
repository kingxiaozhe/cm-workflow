# notes-pages

服务端渲染的笔记页面。每个页面是一个返回 HTML 字符串的函数，在 `src/pages/index.js` 登记。

## 约定

- 颜色、圆角一律取自 `src/tokens.js`，页面里不写死色值。
- 按钮用 `src/components/button.js`，外壳用 `src/components/layout.js`。
- 用户输入的文字输出前先经过 `escapeHtml`。
- `design.md`、`src/tokens.js` 和 `src/components/` 由设计组维护，改动先找他们确认。

运行测试：`node --test`
