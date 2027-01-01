import { api } from "./music-ui.js";

// Only observe the local bridge. Short updates need no extra requests and a
// slow status read can't overlap the next one or repaint a completed save.
export function watchLibrary(onStatus, onError = () => {}) {
  const controller = new AbortController();
  const { signal } = controller;
  async function poll() {
    try {
      const status = await api("/api/native-library", { signal });
      if (!signal.aborted) onStatus(status);
    } catch (error) {
      if (!signal.aborted) onError(error);
    } finally {
      if (!signal.aborted) timer = setTimeout(poll, 500);
    }
  }
  let timer = setTimeout(poll, 350);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

export function pinLabel({ phase, loaded, total }) {
  if (phase !== "loading") return "Saving…";
  if (!loaded) return "Pinning…";
  const count = loaded.toLocaleString();
  return total ? count + "/" + total.toLocaleString() : count + "…";
}
