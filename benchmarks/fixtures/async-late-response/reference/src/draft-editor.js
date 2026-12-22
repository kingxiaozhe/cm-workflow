import {createStore} from './store.js';
import {errorMessage} from './errors.js';

export function createDraftEditor({api, id}) {
  const store = createStore({text: '', dirty: false, saving: false, error: null});
  // 保存逐个发送：后一次保存要等前一次结束，服务器上留下的总是最后一次提交的正文。
  let queue = Promise.resolve(), waiting = 0;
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
    save() {
      const {text} = store.get();
      waiting++;
      store.set({saving: true, error: null});
      queue = queue.then(async () => {
        let error = null;
        try {
          await api.saveDraft({id, text});
        } catch (reason) {
          error = errorMessage(reason);
        }
        waiting--;
        const unchanged = store.get().text === text;
        store.set({saving: waiting > 0, error, dirty: error ? true : !unchanged});
      });
      return queue;
    },
  };
}
