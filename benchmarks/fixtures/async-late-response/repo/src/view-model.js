export function searchSummary({query, results, loading, error}) {
  if (error) return `搜索失败：${error}`;
  if (loading) return '搜索中…';
  return query ? `“${query}”有 ${results.length} 条结果` : '';
}

export function draftBadge({dirty, saving, error}) {
  if (saving) return '保存中…';
  if (error) return `保存失败：${error}`;
  return dirty ? '未保存' : '已保存';
}
