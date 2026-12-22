import {ENDPOINTS} from './endpoints.js';

// request(method, url, body) 由宿主页面注入。
export function createApi(request) {
  return {
    search: query => request('GET', `${ENDPOINTS.search}?q=${encodeURIComponent(query)}`),
    loadDraft: id => request('GET', `${ENDPOINTS.drafts}/${id}`),
    saveDraft: ({id, text}) => request('PUT', `${ENDPOINTS.drafts}/${id}`, {text}),
  };
}
