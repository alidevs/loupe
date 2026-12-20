import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles/base.css";
import "./styles/values.css";
import "./styles/shell.css";
import "./styles/glass.css";
import "./styles/studio.css";
import { App } from "./App";
import { CrashBoundary } from "./shell/Crash";
import { logCrash } from "./shell/crashReport";
import { useStore } from "./store";
import { startSettingsEffects } from "./data/settings";
import { startStudioEffects } from "./data/studio";
import { hydrate } from "./data/queries";
import { api } from "./data/api";
import { setRegion } from "./lib/format";

// Lets screenshot automation drive navigation in development.
if (import.meta.env.DEV) Object.assign(window, { loupe: useStore });

// Appearance first, so the first paint is already in the right theme.
startSettingsEffects();
startStudioEffects();

// SQL, identifiers and JSON are not prose: no spell check, autocorrect, auto-capitalisation or autofill on any
// editable surface, including ones that appear later. Components set the same attributes themselves; this is the net.
const EDITABLE = "input, textarea, [contenteditable]";
const plain = (el: Element) => {
  el.setAttribute("spellcheck", "false");
  el.setAttribute("autocorrect", "off");
  el.setAttribute("autocapitalize", "off");
  el.setAttribute("autocomplete", "off");
};
document.querySelectorAll(EDITABLE).forEach(plain);
new MutationObserver((records) => {
  for (const r of records)
    r.addedNodes.forEach((n) => {
      if (!(n instanceof Element)) return;
      if (n.matches(EDITABLE)) plain(n);
      if (n.firstElementChild) n.querySelectorAll(EDITABLE).forEach(plain);
    });
}).observe(document.documentElement, { childList: true, subtree: true });

// Saved queries are read before the first render: a query page restored at launch shows its own text, never a blank.
// The Mac's region format too, so the first dates and times already read the way the Mac writes them.
void Promise.all([hydrate(), api.regionFormat().then(setRegion, () => setRegion(null))]).finally(() =>
  createRoot(document.getElementById("root")!, { onCaughtError: logCrash, onUncaughtError: logCrash }).render(
    <CrashBoundary>
      <App />
    </CrashBoundary>,
  ),
);
