import { mount } from "svelte";

import "./app.css";
import App from "./App.svelte";

if (import.meta.env.PROD) {
  window.addEventListener("contextmenu", (event) => {
    const target = event.target as HTMLElement | null;
    if (
      target?.tagName === "INPUT" ||
      target?.tagName === "TEXTAREA" ||
      target?.isContentEditable
    ) {
      return;
    }
    event.preventDefault();
  });

  window.addEventListener(
    "keydown",
    (event) => {
      const key = event.key.toLowerCase();
      const mod = event.ctrlKey || event.metaKey;
      const isReload = event.key === "F5" || (mod && key === "r");
      const isInspect =
        event.key === "F12" ||
        (mod && event.shiftKey && (key === "i" || key === "j" || key === "c")) ||
        (event.metaKey && event.altKey && (key === "i" || key === "j" || key === "c")) ||
        (mod && key === "u");

      if (isReload || isInspect) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { capture: true },
  );
}

const app = mount(App, {
  target: document.getElementById("app")!,
});

export default app;
