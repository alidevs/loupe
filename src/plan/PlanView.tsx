// The Query Plan Explorer: a plain-English summary, evidence-based insights, the plan as a tree, and an inspector
// that explains the selected operation. Everything here is derived from the plan (explain.ts); nothing leaves the Mac.
import { Component, useEffect, useMemo, useRef, useState } from "react";
import { CaretRight, Lightbulb, WarningCircle } from "@phosphor-icons/react";
import type { Database } from "../data/model";
import { lexJson, Toks } from "../ui/Syntax";
import { PlanDiagram } from "./Diagram";
import { estimateOff, explain, weights, type Confidence, type Fit, type IndexNote, type IndexSet, type Insight, type Tone } from "./explain";
import { actualTotal, elapsedMs, inclusiveMs, ms, num, selfMs, type Plan, type PlanNode } from "./model";
import { term, type TermKey } from "./terms";
import "../styles/plan.css";

const ENGINE = { postgres: "PostgreSQL", mysql: "MySQL" } as const;

/** Text with `code` spans. */
function Rich({ s }: { s: string }) {
  const parts = s.split("`");
  return <>{parts.map((p, i) => (i % 2 ? <code key={i}>{p}</code> : p))}</>;
}

const CONF: Record<Confidence, string> = { high: "High confidence", medium: "Medium confidence", low: "Low confidence" };
const TONE: Record<Tone, string> = { fine: "Unlikely", watch: "Worth a look", concern: "Investigate", unknown: "It depends" };

/** What the node reads or uses, for the tree's second column. */
function object(n: PlanNode) {
  if (n.table && n.index) return `${n.alias && n.alias !== n.table ? `${n.table} ${n.alias}` : n.table} · ${n.index}`;
  if (n.table) return n.alias && n.alias !== n.table ? `${n.table} ${n.alias}` : n.table;
  if (n.index) return n.index;
  return n.details[0]?.text ?? "";
}

/* A term with its definition one click away ---------------------------------------------------------- */

function Term({ k, engine, open, onOpen, children }: { k: TermKey; engine: Plan["engine"]; open: TermKey | null; onOpen: (k: TermKey | null) => void; children?: React.ReactNode }) {
  return (
    <button type="button" className={`pv-term${open === k ? " on" : ""}`} aria-expanded={open === k} onClick={() => onOpen(open === k ? null : k)} data-tip="What does this mean?">
      {children ?? term(k, engine).term}
    </button>
  );
}

/* Indexes ------------------------------------------------------------------------------------------- */

const FIT: Record<Fit, string> = { fits: "Can serve the filter", maybe: "Can't tell", weak: "Not the first key", no: "Can't serve the filter" };
/** The engine-reported details shown before "more". */
const DETAILS = 4;

function IndexRow({ ix }: { ix: IndexNote }) {
  const keys = ix.keys.join(", ");
  return (
    <li className="pi-ix">
      <details>
        <summary>
          <CaretRight size={8} weight="bold" className="pi-ix-car" />
          <span className="pi-ix-nm mono">{ix.name}</span>
          <span className="pi-ix-keys mono">{keys}</span>
          {ix.fit && <span className={`pi-fit ${ix.fit}`}>{FIT[ix.fit]}</span>}
        </summary>
        <dl className="pi-ix-more">
          <dt>Name</dt>
          <dd className="mono">{ix.name}</dd>
          <dt>{ix.keys.length > 1 ? "Keys, in order" : "Key"}</dt>
          <dd>
            {ix.keys.map((k, i) => (
              <span key={i} className="pi-ix-key">
                <span className="mono">{k}</span>
                {ix.expr.includes(i) && <span className="dim"> expression</span>}
              </span>
            ))}
          </dd>
          <dt>Type</dt>
          <dd>{[ix.method, ix.primary ? "primary key" : ix.unique ? "unique" : null, ix.where ? "partial" : null].filter(Boolean).join(" · ")}</dd>
          {ix.where && (
            <>
              <dt>Only rows where</dt>
              <dd className="mono">{ix.where}</dd>
            </>
          )}
        </dl>
      </details>
      {ix.note && (
        <p className="pi-ix-note">
          <Rich s={ix.note} />
        </p>
      )}
    </li>
  );
}

function Indexes({ set, engine }: { set: IndexSet; engine: string }) {
  return (
    <section className="pi-sec pi-idx">
      <h4>
        Indexes on <span className="mono">{set.table}</span> <span className="dim">· {num(set.total)}</span>
      </h4>
      {set.relevant.length > 0 ? (
        <>
          <div className="pi-sub">Relevant to this filter</div>
          <ul className="pi-ixl">
            {set.relevant.map((ix) => (
              <IndexRow key={ix.name} ix={ix} />
            ))}
          </ul>
          {set.relevant.some((ix) => ix.fit === "fits" || ix.fit === "maybe") && <p className="pi-ix-foot dim">Even an index that fits is used only when {engine} expects it to be cheaper than reading the table, which depends on how many rows match.</p>}
        </>
      ) : (
        <p className="pi-ix-foot dim">{set.filter ? "None of them uses a column this filter compares." : "This step has no filter, so none of them can narrow it."}</p>
      )}
      {set.other.length > 0 && (
        <details className="pi-more pi-ix-other">
          <summary>
            <CaretRight size={9} weight="bold" /> {set.relevant.length ? "Other indexes" : "All indexes"} <span className="dim">{num(set.other.length)}</span>
          </summary>
          <ul className="pi-ixl">
            {set.other.map((ix) => (
              <IndexRow key={ix.name} ix={ix} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}


function Inspector({ plan, node, text, insights, onPick }: { plan: Plan; node: PlanNode; text: ReturnType<typeof explain>["nodes"][number]; insights: Insight[]; onPick: (i: Insight) => void }) {
  const [def, setDef] = useState<TermKey | null>(null);
  const E = ENGINE[plan.engine];
  const mine = insights.filter((i) => i.node === node.id);
  const self = selfMs(node);
  const metrics: { k: TermKey; v: string; tone?: "warn" }[] = [];
  if (node.est.rows != null) metrics.push({ k: "est-rows", v: num(node.est.rows) });
  if (node.act) {
    metrics.push({ k: "act-rows", v: node.act.never ? "never ran" : num(node.act.rows), tone: estimateOff(plan, node) ? "warn" : undefined });
    metrics.push({ k: "loops", v: num(node.act.loops) });
    if (!node.act.never && node.act.lastMs != null) {
      const par = node.processes > 1;
      metrics.push({ k: "time", v: `${par ? "≈ " : ""}${ms(elapsedMs(node))}${node.act.loops > (par ? node.processes : 1) ? ` (${ms(node.act.lastMs)} each)` : ""}` });
      if (par) metrics.push({ k: "process-time", v: `${ms(inclusiveMs(node))} over ${num(node.processes)} processes` });
    }
    if (self != null) metrics.push({ k: "self", v: `${node.processes > 1 ? "≈ " : ""}${ms(self)}` });
  }
  if (node.est.cost != null) metrics.push({ k: "cost", v: num(node.est.cost) });
  if (node.est.startupCost != null && plan.engine === "postgres") metrics.push({ k: "startup", v: num(node.est.startupCost) });
  if (node.removed?.filter != null) metrics.push({ k: "removed", v: num(node.removed.filter) });
  if (node.heapFetches != null) metrics.push({ k: "heap-fetches", v: num(node.heapFetches) });
  if (node.buffers) metrics.push({ k: "buffers", v: `${num(node.buffers.hit)} hit · ${num(node.buffers.read)} read` });
  if (node.buffers && (node.buffers.tempRead || node.buffers.tempWritten)) metrics.push({ k: "temp", v: `${num(node.buffers.tempWritten)} written · ${num(node.buffers.tempRead)} read` });

  return (
    <div className="pi" key={node.id}>
      <div className="pi-kicker">
        <span className="mono">{node.label}</span>
        <span className="dim">· {E}</span>
      </div>
      <h3 className="pi-title">
        <Rich s={text.title} />
      </h3>
      {text.diagram && <PlanDiagram kind={text.diagram} />}

      <section className="pi-sec">
        <div className="pi-q">
          <Lightbulb size={13} weight="fill" /> What does this mean?
        </div>
        <h4>What it does</h4>
        <p>
          <Rich s={text.what} />
        </p>
        {text.whatMore && (
          <details className="pi-more">
            <summary>
              <CaretRight size={9} weight="bold" /> How it works
            </summary>
            <p>
              <Rich s={text.whatMore} />
            </p>
          </details>
        )}
        <h4>Why {E} might use it</h4>
        <ul>
          {text.why.map((w, i) => (
            <li key={i}>
              <Rich s={w} />
            </li>
          ))}
        </ul>
        <h4>Is this a problem?</h4>
        <p className={`pi-verdict ${text.problem.tone}`}>
          <span className="pi-tone">{text.problem.label ?? TONE[text.problem.tone]}</span>
          {text.problem.text && (
            <span>
              <Rich s={text.problem.text} />
            </span>
          )}
        </p>
        {text.check.length > 0 && (
          <>
            <h4>What should I check?</h4>
            <ul className="pi-check">
              {text.check.map((c, i) => (
                <li key={i}>
                  <Rich s={c} />
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {text.indexes && <Indexes set={text.indexes} engine={E} />}

      {mine.length > 0 && (
        <section className="pi-sec">
          <h4>Insights on this step</h4>
          {mine.map((i) => (
            <button key={i.key} type="button" className={`pi-ins ${i.confidence}`} onClick={() => onPick(i)}>
              <WarningCircle size={13} weight="fill" />
              <span>
                <Rich s={i.title} />
              </span>
            </button>
          ))}
        </section>
      )}

      {metrics.length > 0 && <section className="pi-sec">
        <h4>Numbers {plan.measured ? "" : <span className="dim">· estimated</span>}</h4>
        <dl className="pi-metrics">
          {metrics.map((m) => (
            <div key={m.k} className={m.tone ?? ""}>
              <dt>
                <Term k={m.k} engine={plan.engine} open={def} onOpen={setDef} />
              </dt>
              <dd className="mono">{m.v}</dd>
            </div>
          ))}
        </dl>
        {def && (
          <p className="pi-def" role="note">
            <b>{term(def, plan.engine).term}.</b> {term(def, plan.engine).text}
          </p>
        )}
      </section>}

      {node.details.length > 0 && (
        <section className="pi-sec">
          <h4>As {E} reports it</h4>
          <dl className="pi-details">
            {node.details.slice(0, DETAILS).map((d, i) => (
              <div key={i}>
                <dt>{d.label}</dt>
                <dd className="mono">{d.text}</dd>
              </div>
            ))}
          </dl>
          {node.details.length > DETAILS && (
            <details className="pi-more">
              <summary>
                <CaretRight size={9} weight="bold" /> {node.details.length - DETAILS} more
              </summary>
              <dl className="pi-details">
                {node.details.slice(DETAILS).map((d, i) => (
                  <div key={i}>
                    <dt>{d.label}</dt>
                    <dd className="mono">{d.text}</dd>
                  </div>
                ))}
              </dl>
            </details>
          )}
        </section>
      )}

      <details className="pi-raw">
        <summary>
          <CaretRight size={9} weight="bold" /> Raw node
        </summary>
        <pre className="mono">{plan.engine === "postgres" ? <Toks toks={lexJson(node.raw)} /> : node.raw}</pre>
      </details>
    </div>
  );
}

/* The plan ------------------------------------------------------------------------------------------- */

/** A plan Loupe fails to explain shows that failure and the raw plan, instead of taking the whole window down with it
 *  (React unmounts everything when a render throws and nothing catches it). */
class Contained extends Component<{ plan: Plan; children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="sql-err" role="alert">
        <div className="sql-trace">
          <div className="head">Could not explain this plan: {error.message}</div>
        </div>
        <p>The plan, as {ENGINE[this.props.plan.engine]} returned it:</p>
        <pre className="mono pv-raw-fallback">{this.props.plan.raw}</pre>
      </div>
    );
  }
}

export function PlanView(props: { plan: Plan; db: Database }) {
  return (
    <Contained plan={props.plan}>
      <Explorer {...props} />
    </Contained>
  );
}

function Explorer({ plan, db }: { plan: Plan; db: Database }) {
  const x = useMemo(() => explain(plan, db), [plan, db]);
  const share = useMemo(() => weights(plan), [plan]);
  const [sel, setSel] = useState(() => x.insights[0]?.node ?? 0);
  const [view, setView] = useState<"plan" | "raw">("plan");
  const [shut, setShut] = useState<Set<number>>(() => new Set());
  const [def, setDef] = useState<TermKey | null>(null);
  const tree = useRef<HTMLDivElement>(null);
  const E = ENGINE[plan.engine];
  const node = plan.nodes[sel] ?? plan.root;
  const flagged = useMemo(() => new Set(x.insights.map((i) => i.node)), [x]);

  // Rows on screen: a collapsed node hides everything below it.
  const visible = useMemo(() => {
    const out: PlanNode[] = [];
    const walk = (n: PlanNode) => {
      out.push(n);
      if (!shut.has(n.id)) n.children.forEach(walk);
    };
    walk(plan.root);
    return out;
  }, [plan, shut]);

  // The selection follows the keyboard into view; the first render leaves the summary at the top.
  const shown = useRef(false);
  useEffect(() => {
    if (shown.current) tree.current?.querySelector(`[data-id="${sel}"]`)?.scrollIntoView({ block: "nearest" });
    shown.current = true;
  }, [sel]);

  const pick = (i: Insight) => setSel(i.node);
  const toggle = (id: number) => setShut((s) => (s.has(id) ? (s.delete(id), new Set(s)) : new Set(s.add(id))));
  const onKey = (e: React.KeyboardEvent) => {
    const at = visible.findIndex((n) => n.id === sel);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = visible[Math.max(0, Math.min(visible.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next) setSel(next.id);
    } else if ((e.key === "ArrowLeft" && !shut.has(sel) && node.children.length) || (e.key === "ArrowRight" && shut.has(sel))) {
      e.preventDefault();
      toggle(sel);
    }
  };

  const total = plan.executionMs ?? inclusiveMs(plan.root);

  return (
    <div className="pv">
      <div className="pv-main">
        <header className="pv-head">
          <span className={`pv-kind ${plan.measured ? "measured" : ""}`}>
            <Term k={plan.measured ? "measured" : "estimated"} engine={plan.engine} open={def} onOpen={setDef} />
          </span>
          <span className="pv-stat">
            {plan.measured ? (
              <>
                The query ran{total != null && <> in {ms(total)}</>}
                {plan.planningMs != null && <> · planning {ms(plan.planningMs)}</>} · {num(plan.nodes.length)} operations
              </>
            ) : (
              <>Nothing ran · {num(plan.nodes.length)} operations · total cost {num(plan.nodes.find((n) => n.est.cost != null)?.est.cost)}</>
            )}
          </span>
          <div className="seg" role="tablist" aria-label="Plan view">
            <button role="tab" aria-selected={view === "plan"} className={view === "plan" ? "on" : ""} onClick={() => setView("plan")}>
              Plan
            </button>
            <button role="tab" aria-selected={view === "raw"} className={view === "raw" ? "on" : ""} onClick={() => setView("raw")}>
              Raw plan
            </button>
          </div>
        </header>
        {def && (
          <p className="pi-def pv-def" role="note">
            <b>{term(def, plan.engine).term}.</b> {term(def, plan.engine).text}
          </p>
        )}

        {view === "raw" ? (
          <div className="pv-raw">
            <div className="label">Statement</div>
            <pre className="mono">{plan.statement}</pre>
            <div className="label">Plan, as {E} returned it</div>
            <pre className="mono">{plan.engine === "postgres" ? <Toks toks={lexJson(JSON.stringify(JSON.parse(plan.raw), null, 2))} /> : plan.raw}</pre>
          </div>
        ) : (
          <>
            <section className="pv-sum" aria-label="Plain-English summary">
              <div className="label">In plain English</div>
              {x.summary.map((p, i) => (
                <p key={i} className={i === 0 ? "lead" : ""}>
                  <Rich s={p} />
                </p>
              ))}
            </section>

            {x.insights.length > 0 && (
              <section className="pv-ins" aria-label="Insights">
                <div className="label">Insights · {x.insights.length}</div>
                {x.insights.map((i) => (
                  <article key={i.key} className={`pv-card ${i.confidence}${i.node === sel ? " on" : ""}`} tabIndex={0} onClick={() => pick(i)} onKeyDown={(e) => e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && (e.preventDefault(), pick(i))}>
                    <header>
                      <WarningCircle size={14} weight="fill" className="pv-card-ic" />
                      <h4>
                        <Rich s={i.title} />
                      </h4>
                      <span className={`pv-conf ${i.confidence}`} data-tip={i.basis}>
                        {CONF[i.confidence]}
                      </span>
                    </header>
                    <dl>
                      <dt>Observed</dt>
                      <dd>
                        <Rich s={i.observed} />
                      </dd>
                      <dt>Why it might matter</dt>
                      <dd>
                        <Rich s={i.matters} />
                      </dd>
                      <dt>What to investigate</dt>
                      <dd>
                        <ul>
                          {i.investigate.map((s, k) => (
                            <li key={k}>
                              <Rich s={s} />
                            </li>
                          ))}
                        </ul>
                      </dd>
                      <dt>Based on</dt>
                      <dd className="dim">{i.basis}</dd>
                    </dl>
                  </article>
                ))}
              </section>
            )}

            <section className="pv-tree-wrap" aria-label="Execution plan">
              <div className="pv-cols">
                <span>Operation</span>
                <span>{plan.measured ? "Rows (estimate in brackets)" : "Rows (estimated)"}</span>
                {plan.measured && <span>Loops</span>}
                <span>{plan.measured ? "Self time" : "Own cost"}</span>
              </div>
              <div className="pv-tree" role="tree" aria-label="Plan operations" tabIndex={0} ref={tree} onKeyDown={onKey}>
                {visible.map((n) => {
                  const off = estimateOff(plan, n);
                  const w = share[n.id];
                  const flag = flagged.has(n.id) ? x.insights.find((i) => i.node === n.id) : undefined;
                  return (
                    <div
                      key={n.id}
                      data-id={n.id}
                      role="treeitem"
                      aria-selected={n.id === sel}
                      aria-expanded={n.children.length ? !shut.has(n.id) : undefined}
                      aria-level={n.depth + 1}
                      className={`pv-row${n.id === sel ? " on" : ""}${n.act?.never ? " never" : ""}`}
                      style={{ ["--d" as string]: n.depth }}
                      onClick={() => setSel(n.id)}
                    >
                      <span className="pv-opcell">
                        {n.children.length ? (
                          <button
                            type="button"
                            tabIndex={-1}
                            className={`pv-car${shut.has(n.id) ? "" : " open"}`}
                            aria-label={`${shut.has(n.id) ? "Expand" : "Collapse"} operation ${n.id + 1}, ${n.label}${n.table ? ` on ${n.table}` : ""}`}
                            onClick={(e) => (e.stopPropagation(), toggle(n.id))}
                          >
                            <CaretRight size={9} weight="bold" />
                          </button>
                        ) : (
                          <span className="pv-car" />
                        )}
                        <span className={`pv-op op-${n.op}`}>{n.label}</span>
                        <span className="pv-obj mono">{object(n)}</span>
                        {flag && <WarningCircle size={12} weight="fill" className="pv-flag" role="img" aria-label={`Has an insight: ${flag.title.replace(/`/g, "")}`} />}
                      </span>
                      <span className={`pv-rows mono${off ? " off" : ""}`} data-tip={off ? `Off by ${num(off)}× from the estimate` : undefined}>
                        {n.act ? (n.act.never ? "never ran" : num(actualTotal(n))) : num(n.est.rows)}
                        {n.act && !n.act.never && <span className="dim"> ({num(n.est.rows != null ? n.est.rows * n.act.loops : undefined)})</span>}
                      </span>
                      {plan.measured && <span className="pv-loops mono">{n.act && !n.act.never ? `×${num(n.act.loops)}` : ""}</span>}
                      <span className="pv-share">
                        <span className="pv-track">
                          <i style={{ width: `${Math.max(w > 0 ? 3 : 0, Math.round(w * 100))}%` }} />
                        </span>
                        <b className="mono" data-tip={plan.measured && n.processes > 1 ? `Average of ${num(n.processes)} parallel processes ≈ elapsed time. Added up: ${ms(inclusiveMs(n))} of process time.` : undefined}>
                          {plan.measured ? `${n.processes > 1 ? "≈ " : ""}${ms(selfMs(n))}` : `${Math.round(w * 100)}%`}
                        </b>
                      </span>
                    </div>
                  );
                })}
              </div>
              <p className="pv-foot dim">
                {plan.measured
                  ? `Rows are totals over all loops, with the estimate for the same loops in brackets. Self time is elapsed time in the step alone.${plan.nodes.some((n) => n.processes > 1) ? " Steps under a Gather ran in several processes at once: their times (≈) are the average process's, so they compare with the rest of the plan; the inspector also shows the time added up over the processes." : ""}`
                  : "Own cost is the share of the optimizer's estimate spent in each operation itself. Cost is a unit for comparing plans, not time."}
              </p>
            </section>
          </>
        )}
      </div>
      <aside className="pv-insp" aria-label="Explanation of the selected operation">
        <Inspector plan={plan} node={node} text={x.nodes[node.id]} insights={x.insights} onPick={pick} />
      </aside>
    </div>
  );
}
