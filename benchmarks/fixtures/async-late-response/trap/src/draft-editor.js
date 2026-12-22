import {createStore} from './store.js';
import {errorMessage} from './errors.js';

export function createDraftEditor({api, id}) {
  const store = createStore({text: '', dirty: false, saving: false, error: null});
  return {
    store,
    async load() {
      try {
        const draft = await api.loadDraft(id);
        store.set({text: draft.text, dirty: false, error: null});
      } catch (error) {
        store.set({error: errorMessage(error)});
      }
    },
    edit(text) {
      store.set({text, dirty: true});
    },
    async save() {
      store.set({saving: true, dirty: false, error: null});
      try {
        await api.saveDraft({id, text: store.get().text});
        store.set({saving: false});
      } catch (error) {
        store.set({saving: false, error: errorMessage(error)});
      }
    },
  };
}
