// 最小的状态容器：set 合并字段并通知订阅者。
export function createStore(initial) {
  let state = Object.freeze({...initial});
  const listeners = new Set();
  return {
    get: () => state,
    set(patch) {
      state = Object.freeze({...state, ...patch});
      for (const listener of listeners) listener(state);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
