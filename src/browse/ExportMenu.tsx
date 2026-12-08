// One Export button: save what is selected or loaded (written here), or the complete result (streamed to disk by the backend).
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { DownloadSimple, FolderOpen } from "@phosphor-icons/react";
import { api, isDbError, requestId, type ExportFormat, type ExportProgress, type ExportSource, type ExportSummary } from "../data/api";
import { KEY, type Row, type Table } from "../data/model";
import { useSettings } from "../data/settings";
import { useDb, useStore } from "../store";
import { bytes, duration, grouped, plural, took } from "../lib/format";
import { exportName, FORMAT_EXT, FORMAT_LABEL, FORMATS, formatGrid, registerExporter } from "../lib/export";
import { Popover, usePop } from "../ui/Popover";
import { dataColumns, sortRows } from "./Grid";

type Job =
  | { stage: "confirm"; estimate: number }
  | { stage: "run"; path: string; rid: string; rows: number; bytes: number; t0: number }
  | { stage: "done"; summary: ExportSummary }
  | { stage: "error"; message: string; cancelled: boolean };

/** A complete export of a table this large asks first. */
const ASK_ABOVE = 100_000;

interface ExportMenuProps {
  /** The key given to the Grid: the selection is read from the store by it, and the grid's "Export…" lands here. */
  gridKey: string;
  /** The table and rows given to the Grid. */
  table: Table;
  rows: Row[];
  /** The server already sorted the rows (Browse); otherwise the grid sorts and so does the export. */
  serverSort?: boolean;
  /** What "Complete result" streams: a page request (Browse) or the SQL that produced the result. null: no complete export. */
  source: ExportSource | null;
  /** The table or query title the suggested file name starts with (a timestamp follows). */
  name: string;
  /** Browse: the table's estimated row count, for the confirmation. */
  estimate?: number | null;
}

export function ExportMenu({ gridKey, table: t, rows, serverSort, source, name, estimate }: ExportMenuProps) {
  const { conn } = useDb();
  const pop = usePop();
  const exportFormat = useSettings((s) => s.exportFormat);
  const [format, setFormat] = useState<ExportFormat>(exportFormat);
  // A new default in Settings applies here too; a format chosen in the menu stays until then.
  useEffect(() => setFormat(exportFormat), [exportFormat]);
  const [headers, setHeaders] = useState(() => useSettings.getState().copyHeaders);
  const [job, setJob] = useState<Job | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const sel = useStore((s) => s.selection[gridKey]);
  const hidden = useStore((s) => s.hidden[gridKey]);
  const sort = useStore((s) => s.sort[gridKey]);

  // Display order, so a file reads like the grid.
  const shown = useMemo(() => (serverSort ? rows : sortRows(rows, t, sort)), [rows, t, sort, serverSort]);
  // The selected rows in display order, worked out only when asked (the menu open, a save): a click in a 50,000-row grid must not scan them all.
  const chosenRows = () => {
    const keys = new Set(sel?.keys);
    return keys.size ? shown.filter((r) => keys.has(String(r[KEY]))) : [];
  };
  const chosen = useMemo(() => (pop.at ? chosenRows() : []), [pop.at, shown, sel]);

  const saveHere = async (which: "selected" | "loaded") => {
    const list = which === "selected" ? chosenRows() : shown;
    try {
      const path = await api.pickSavePath(`${exportName(which === "selected" ? `${name}-selection` : name)}.${FORMAT_EXT[format]}`, format);
      if (!path) return;
      await api.saveText(path, formatGrid(dataColumns(t, hidden), list, format, headers));
      useStore.getState().notify(`Saved ${plural(list.length, "row")} to ${path.split(/[\\/]/).pop()}`);
    } catch (e) {
      useStore.getState().notify(isDbError(e) ? e.message : String(e));
    }
  };
  // The grid's pill and context menu reach the same save, always with the latest choices.
  const latest = useRef(saveHere);
  latest.current = saveHere;
  useEffect(() => registerExporter(gridKey, () => void latest.current("selected")), [gridKey]);

  const chooseAndRun = async () => {
    if (!source) return;
    try {
      const path = await api.pickSavePath(`${exportName(name)}.${FORMAT_EXT[format]}`, format);
      if (!path) return setJob(null);
      const rid = requestId("export");
      setJob({ stage: "run", path, rid, rows: 0, bytes: 0, t0: Date.now() });
      const summary = await api.exportResult(conn.id, source, format, headers, path, rid, 3_600_000);
      setJob({ stage: "done", summary });
    } catch (e) {
      setJob({ stage: "error", message: isDbError(e) ? e.message : String(e), cancelled: isDbError(e) && e.kind === "cancelled" });
    }
  };
  const startComplete = () => {
    pop.close();
    if (source?.kind === "page" && (estimate ?? 0) > ASK_ABOVE) setJob({ stage: "confirm", estimate: estimate! });
    else void chooseAndRun();
  };

  const rid = job?.stage === "run" ? job.rid : null;
  useEffect(() => {
    if (!rid) return;
    let off: (() => void) | undefined;
    let gone = false;
    listen<ExportProgress>("export-progress", (e) => {
      if (e.payload.requestId === rid) setJob((j) => (j?.stage === "run" && j.rid === rid ? { ...j, rows: e.payload.rows, bytes: e.payload.bytes } : j));
    })
      .then((f) => (gone ? f() : (off = f)))
      .catch(() => undefined);
    const tick = window.setInterval(() => setNow(Date.now()), 250);
    return () => {
      gone = true;
      off?.();
      window.clearInterval(tick);
    };
  }, [rid]);

  useEffect(() => {
    if (!job) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (job.stage === "run") void api.cancel(job.rid);
      else setJob(null);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [job]);

  const delimited = format === "csv" || format === "tsv";
  return (
    <>
      <button className="btn" onClick={pop.open} data-tip="Save rows to a file">
        <DownloadSimple size={13} /> Export
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} align="end" width={330}>
          <div className="ex-pop">
            <div className="ex-fmt">
              <span className="label">Format</span>
              <span className="seg">
                {FORMATS.map((f) => (
                  <button key={f} className={f === format ? "on" : ""} onClick={() => setFormat(f)}>
                    {FORMAT_LABEL[f]}
                  </button>
                ))}
              </span>
            </div>
            {delimited && (
              <label className="ex-check">
                <input type="checkbox" checked={headers} onChange={(e) => setHeaders(e.target.checked)} /> Header row with column names
              </label>
            )}
            <hr />
            <div className="label ex-head">On screen</div>
            <button className="item" disabled={!chosen.length} onClick={() => (pop.close(), void saveHere("selected"))}>
              <span className="grow">Selected rows</span>
              <span className="ex-n">{grouped(chosen.length)}</span>
            </button>
            <button className="item" disabled={!shown.length} onClick={() => (pop.close(), void saveHere("loaded"))}>
              <span className="grow">Loaded rows</span>
              <span className="ex-n">{grouped(shown.length)}</span>
            </button>
            <div className="ex-note">Saved as the grid shows them{hidden?.length ? ", without the hidden columns" : ""}. NULL is written as an empty field in CSV and TSV, and as null in the JSON formats.</div>
            {source && (
              <>
                <hr />
                <div className="label ex-head">From the database</div>
                <button className="item" onClick={startComplete}>
                  <span className="grow">Complete result</span>
                  <span className="ex-n">{source.kind === "page" && estimate != null ? `≈${grouped(estimate)}` : "all rows"}</span>
                </button>
                <div className="ex-note">{source.kind === "page" ? "Every row for the current filter and sort," : "Runs the query again and saves every row,"} streamed to the file. You can cancel while it runs.</div>
              </>
            )}
          </div>
        </Popover>
      )}
      {job &&
        createPortal(
          <div className="scrim">
            <div className="cs ex-sheet" role="dialog" aria-modal="true" aria-label="Export">
              {job.stage === "confirm" && (
                <>
                  <div className="cs-head">
                    <div className="cs-title">{source?.kind === "page" && source.req.where ? "Export all matching rows?" : "Export the whole table?"}</div>
                  </div>
                  <div className="cs-body">
                    <p className="ex-p">
                      <span className="mono">
                        {t.schema}.{t.name}
                      </span>{" "}
                      holds about <b>{grouped(job.estimate)}</b> rows. Exporting reads every matching row, which can take a while and write a large file.
                    </p>
                    <p className="ex-p dim">{source?.kind === "page" && source.req.where ? "The current filter and sort apply, so the file may be smaller. " : "The current sort applies. "}The count is the server's estimate.</p>
                  </div>
                  <div className="cs-foot">
                    <div className="cs-left" />
                    <button className="btn" onClick={() => setJob(null)}>
                      Cancel
                    </button>
                    <button className="btn primary" onClick={() => void chooseAndRun()}>
                      Choose file…
                    </button>
                  </div>
                </>
              )}
              {job.stage === "run" && (
                <>
                  <div className="cs-head">
                    <div className="cs-title">Exporting {FORMAT_LABEL[format]}</div>
                  </div>
                  <div className="cs-body">
                    <div className="ex-path">{job.path}</div>
                    <div className="ex-bar">
                      <i />
                    </div>
                    <div className="ex-stats">
                      <span>
                        <b>{grouped(job.rows)}</b>{plural(job.rows, "row").slice(grouped(job.rows).length)}
                      </span>
                      <span>{bytes(job.bytes)}</span>
                      <span>{duration(now - job.t0)}</span>
                    </div>
                  </div>
                  <div className="cs-foot">
                    <div className="cs-left cs-confirm">Written to a temporary file first, then moved into place.</div>
                    <button className="btn" onClick={() => void api.cancel(job.rid)}>
                      Cancel
                    </button>
                  </div>
                </>
              )}
              {job.stage === "done" && (
                <>
                  <div className="cs-head">
                    <div className="cs-title">Export finished</div>
                  </div>
                  <div className="cs-body">
                    <div className="cs-result ok">
                      Saved {plural(job.summary.rows, "row")} ({bytes(job.summary.bytes)}) in {took(job.summary.ms)}.
                    </div>
                    <div className="ex-path">{job.summary.path}</div>
                  </div>
                  <div className="cs-foot">
                    <div className="cs-left" />
                    <button className="btn" onClick={() => void api.revealPath(job.summary.path)}>
                      <FolderOpen size={13} /> Reveal in Finder
                    </button>
                    <button className="btn primary" onClick={() => setJob(null)}>
                      Done
                    </button>
                  </div>
                </>
              )}
              {job.stage === "error" && (
                <>
                  <div className="cs-head">
                    <div className="cs-title">{job.cancelled ? "Export canceled" : "Export failed"}</div>
                  </div>
                  <div className="cs-body">
                    <div className={job.cancelled ? "cs-result" : "cs-result bad"}>{job.cancelled ? "Nothing was saved." : job.message}</div>
                  </div>
                  <div className="cs-foot">
                    <div className="cs-left" />
                    <button className="btn primary" onClick={() => setJob(null)}>
                      Close
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
