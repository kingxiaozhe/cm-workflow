import {createStore} from './store.js';
import {errorMessage} from './errors.js';

export function createSearchPanel({api}) {
  const store = createStore({query: '', results: [], loading: false, error: null});
  // 每次输入领一个新编号；响应回来时编号已旧，就不再写入。
  let latest = 0;
  const clear = () => {
    latest++;
    store.set({query: '', results: [], loading: false, error: null});
  };
  return {
    store,
    clear,
    async type(input) {
      const query = input.trim();
      if (!query) return clear();
      const current = ++latest;
      store.set({query, results: [], loading: true, error: null});
      try {
        const results = await api.search(query);
        if (current === latest) store.set({results, loading: false});
      } catch (error) {
        if (current === latest) store.set({loading: false, error: errorMessage(error)});
      }
    },
  };
}
