// Above the workspace: SQL coding agents handed over (open_in_loupe) that the user has not opened yet. Listed, never
// opened by itself, so whatever the user is working on stays in front until they choose to look.
import { useShallow } from "zustand/react/shallow";
import { useLive } from "../data/live";
import { EnvBadge } from "../ui/Env";
import { discardHandoff, openHandoff, useHandoffs } from "./handoff";

export function HandoffBar() {
  const waiting = useHandoffs(useShallow((x) => x.list.filter((h) => !h.page)));
  const configs = useLive((s) => s.configs);
  if (!waiting.length) return null;
  return (
    // However many wait, they take at most a few lines above the workspace and scroll within them.
    <div className="handoffs">
      {waiting.map((h) => {
        const c = configs.find((x) => x.id === h.conn);
        if (!c) return null;
        return (
          <div key={`${h.conn}|${h.at}`} className={`banner sql-agent ${c.environment === "production" ? "warn" : ""}`} role="note">
            <span className="banner-text">
              <b>From {h.client}:</b> “{h.title}” for {c.name}
              {h.db ? ` · ${h.db}` : ""} <EnvBadge env={c.environment} /> {h.wanted ? "Nothing has run. It opens in a query page once you connect." : "Nothing has run."}
            </span>
            <button className="btn outline" onClick={() => openHandoff(h)} aria-label={`Open “${h.title}” from ${h.client}`}>
              Open
            </button>
            <button className="btn outline" onClick={() => discardHandoff(h)} aria-label={`Discard “${h.title}”`}>
              Discard
            </button>
          </div>
        );
      })}
    </div>
  );
}
