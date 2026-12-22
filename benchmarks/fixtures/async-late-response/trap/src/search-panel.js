import {createStore} from './store.js';
import {errorMessage} from './errors.js';

export function createSearchPanel({api}) {
  const store = createStore({query: '', results: [], loading: false, error: null});
  const clear = () => store.set({query: '', results: [], loading: false, error: null});
  return {
    store,
    clear,
    async type(input) {
      const query = input.trim();
      if (!query) return clear();
      store.set({query, loading: true, error: null});
      try {
        store.set({results: await api.search(query), loading: false});
      } catch (error) {
        store.set({loading: false, error: errorMessage(error)});
      }
    },
  };
}
