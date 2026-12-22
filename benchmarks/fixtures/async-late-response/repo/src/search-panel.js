import {createStore} from './store.js';

export function createSearchPanel({api}) {
  const store = createStore({query: '', results: [], loading: false, error: null});
  return {
    store,
    clear() {
      store.set({query: '', results: [], loading: false, error: null});
    },
  };
}
