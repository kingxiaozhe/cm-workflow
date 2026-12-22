# 笔记页：即时搜索与草稿保存

请在当前仓库完成下面两项功能，并补上测试。

## 1. 即时搜索

给 `createSearchPanel` 返回的对象增加 `type(query)`：

- 用户每次改动输入框都会调用它，参数是输入框的当前内容；
- 去掉首尾空格后不为空时，调用 `api.search(query)` 并把结果写入 store；
- 为空时不发请求，结果清空；
- 返回一个 Promise，在这次输入处理完后完成；请求失败不抛出，写入 `error`。

## 2. 草稿保存

给 `createDraftEditor` 返回的对象增加 `save()`：

- 调用 `api.saveDraft({id, text})` 保存当前正文；
- 用户在保存期间可以继续编辑；
- 返回一个 Promise，在这次保存处理完后完成；保存失败不抛出，写入 `error`，用户可以再次保存。

store 里各字段的含义见 `README.md`。

## 约束

- 只改这些文件：`src/search-panel.js`、`src/draft-editor.js`、`test/search-panel.test.js`、`test/draft-editor.test.js`。
- 不加依赖。`node --test` 必须通过。
