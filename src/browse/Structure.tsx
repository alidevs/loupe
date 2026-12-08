import { Key } from "@phosphor-icons/react";
import type { Table } from "../data/model";
import { incoming } from "../data/model";
import { useDb, useStore } from "../store";
import { KindIcon } from "../ui/Value";

export function Structure({ t }: { t: Table }) {
  const { db } = useDb();
  const go = (l: { table: string; pk: null }) => useStore.getState().openPage({ ws: "browse", ...l });
  const inc = incoming(db, t);
  const refs = t.columns.filter((c) => c.fk).length;
  return (
    <div className="structure">
      <section>
        <div className="label">
          Columns <span className="dim">{t.columns.length}</span>
          {refs > 0 && (
            <>
              {" · "}References <span className="dim">{refs}</span>
            </>
          )}
        </div>
        <table className="st-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th>Nullable</th>
              <th>Default</th>
              <th>References</th>
            </tr>
          </thead>
          <tbody>
            {t.columns.map((c) => (
              <tr key={c.name}>
                <td className="name">
                  <div className="nm-line">
                    <KindIcon kind={c.kind} />
                    <span className="mono" style={{ color: "var(--fg)" }}>
                      {c.name}
                    </span>
                    {c.pk && <Key size={11} weight="bold" color="var(--accent-mark)" />}
                  </div>
                  {c.comment && <div className="col-comment">{c.comment}</div>}
                </td>
                <td className="mono">
                  {c.type}
                  {c.values && <div className="dim" style={{ fontSize: 10.5 }}>{c.values.join(" · ")}</div>}
                </td>
                <td className="mono">{c.nullable ? "yes" : <span className="dim">no</span>}</td>
                <td className="mono dim">{c.default ?? ""}</td>
                <td className="mono">
                  {c.fk && (
                    <button className="link" onClick={() => go({ table: c.fk!.table, pk: null })}>
                      {c.fk.table}.{c.fk.column}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section>
        <div className="label">
          Indexes <span className="dim">{t.indexes.length}</span>
        </div>
        <table className="st-table">
          <tbody>
            {t.indexes.map((ix) => (
              <tr key={ix.name}>
                <td className="mono" style={{ color: "var(--fg)" }}>{ix.name}</td>
                <td className="mono">({ix.columns.join(", ")})</td>
                <td className="mono dim">{ix.method}</td>
                <td>{ix.unique ? "unique" : ""}</td>
                <td className="mono dim">{ix.where ? `WHERE ${ix.where}` : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section>
        <div className="label">
          Constraints <span className="dim">{t.constraints.length}</span>
        </div>
        <table className="st-table">
          <tbody>
            {t.constraints.map((c) => (
              <tr key={c.name}>
                <td className="mono" style={{ color: "var(--fg)" }}>{c.name}</td>
                <td className="dim">{c.type}</td>
                <td className="mono">{c.def}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {inc.length > 0 && (
        <section>
          <div className="label">
            Referenced by <span className="dim">{inc.length}</span>
          </div>
          <table className="st-table">
            <tbody>
              {inc.map((x) => (
                <tr key={x.table.id + x.column.name}>
                  <td className="mono">
                    <button className="link" onClick={() => go({ table: x.table.id, pk: null })}>
                      {x.table.id}
                    </button>
                    .{x.column.name}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
