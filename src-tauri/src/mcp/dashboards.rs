// Dashboards over Loupe MCP: agents read and change the dashboards of the connections they can reach, in the same
// dashboards.json the editor saves (dash.rs), with the editor's own model (src/dash/agent.ts applies each change in
// Loupe's window; this side checks the permission before and after, checks the result again and saves it).
//
// Managing dashboards is a switch of its own (“Allow agents to manage dashboards”), off by default and stored with
// the other grants, so an agent cannot turn it on. It never widens what queries may do: a dashboard query is always
// one read-only statement, and saving a dashboard never runs one. Only preview_dashboard_query runs SQL, as a read
// within the connection's agent limits.
use super::tools::{env_label, fit, need, schema, Agent, Done, Fail};
use super::{guard, Permission};
use crate::dash::{self, DashRequest, ParamIn};
use crate::settings::ConnConfig;
use rmcp::model::{Tool, ToolAnnotations};
use serde_json::{json, Map, Value};
use tauri::Emitter;
use tokio_util::sync::CancellationToken;

/// The most a saved dashboard may weigh: definitions are SQL and settings, never results.
const MAX_BYTES: usize = 1 << 20;

const VIZ: [&str; 17] = ["kpi", "gauge", "line", "area", "bar", "combo", "waterfall", "donut", "funnel", "treemap", "scatter", "histogram", "boxplot", "heatmap", "calendar", "table", "text"];

/// A widget's settings as the editor holds them (src/dash/model.ts Widget). Every key is optional in a change.
fn widget_props() -> Value {
    let cols = json!({ "type": "array", "items": { "type": "string" } });
    json!({
        "title": { "type": "string" },
        "description": { "type": "string", "description": "Shown under the title." },
        "viz": { "type": "string", "enum": VIZ, "description": "Mapping by visualization — kpi: y[0] the number (last row), compare a column to compare with (previous period, target), x a time column for its trend. \
gauge: y[0], compare the target column or goal a fixed target. line/area/bar: x the axis (time or category), y one series per number column, or one y plus group to split long data into series; stacked, horizontal (bar), step (line/area), sort, top. \
combo: x, y the bars, y2 the lines, dualAxis. waterfall: x the steps, y[0] the change, total adds a closing bar. donut/funnel/treemap: x the labels, y[0] the value, group the treemap's parent, top (donut: the rest become Other). \
scatter: x and y[0] numbers, group optional series. histogram: y[0], bins. boxplot: y[0], x an optional category. heatmap: x the columns, group the rows, y[0] the value, agg. calendar: x a date, y[0] the value. \
table: every column; columns hides or formats them. text: markdown only, no sql (use it as a section heading to group the widgets below)." },
        "sql": { "type": "string", "description": "One read-only statement (SELECT, WITH, VALUES, TABLE). Use the dashboard's variables as :name (a date range as :name_start and :name_end, end exclusive); values are bound by the driver. Not run when saved." },
        "markdown": { "type": "string", "description": "Text widgets: Markdown." },
        "x": { "type": ["string", "null"], "description": "Column name." },
        "y": { "anyOf": [{ "type": "string" }, cols], "description": "Value column(s)." },
        "group": { "type": ["string", "null"], "description": "Column: series split (line, area, bar), heatmap rows, treemap parent." },
        "y2": cols,
        "compare": { "type": ["string", "null"] },
        "agg": { "type": "string", "enum": ["sum", "avg", "min", "max", "count", "first"], "description": "How rows sharing an x (and group) combine." },
        "stacked": { "type": "boolean" }, "horizontal": { "type": "boolean" }, "step": { "type": "boolean" }, "legend": { "type": "boolean" },
        "dualAxis": { "type": "boolean" }, "total": { "type": "boolean" }, "lowerIsBetter": { "type": "boolean", "description": "kpi, gauge: a larger value is bad." },
        "sort": { "type": "string", "enum": ["none", "x", "value-desc", "value-asc"] },
        "top": { "type": ["integer", "null"], "minimum": 1 },
        "bins": { "type": ["integer", "null"], "minimum": 1, "maximum": 200 },
        "goal": { "type": ["number", "null"] },
        "numFormat": { "type": "string", "enum": ["auto", "number", "currency", "percent", "compact"] },
        "decimals": { "type": ["integer", "null"], "minimum": 0, "maximum": 10, "description": "Numbers show every digit the database returns: set this for averages and ratios (or round in SQL)." },
        "currency": { "type": "string", "description": "ISO code, e.g. USD, SAR." },
        "dateFormat": { "type": "string", "enum": ["auto", "date", "datetime", "month", "year"] },
        "roles": { "type": "object", "additionalProperties": { "type": "string", "enum": ["num", "time", "cat", "bool", "id", "json"] }, "description": "Read a column differently from what was detected." },
        "columns": { "type": "object", "additionalProperties": { "type": "object", "properties": { "hidden": { "type": "boolean" }, "format": { "type": "string", "enum": ["auto", "number", "currency", "percent", "compact"] } } }, "description": "Table: per column." },
        "mapping": { "type": "string", "enum": ["auto", "manual"], "description": "manual (the default when x/y/group/y2/compare are given) keeps the mapping; auto lets the editor re-suggest it when the result changes." },
        "at": { "type": "object", "properties": { "x": { "type": "integer", "minimum": 0, "maximum": 11 }, "y": { "type": "integer", "minimum": 0 }, "w": { "type": "integer", "minimum": 1, "maximum": 12 }, "h": { "type": "integer", "minimum": 1, "maximum": 40 } },
            "description": "Grid cell: 12 columns, rows of 30 px. Leave x and y out to have it placed (create_dashboard arranges: numbers share a row, a lone one stays compact, charts two to a row, tables and text full width; a w or h you give is kept)." }
    })
}

fn var_props() -> Value {
    json!({
        "name": { "type": "string", "description": "Used as :name in SQL (a daterange as :name_start and :name_end). Letters, digits, _." },
        "label": { "type": "string" },
        "type": { "type": "string", "enum": ["text", "number", "boolean", "date", "daterange", "select", "query"], "description": "select: a fixed list (options). query: a dropdown filled by SQL returning value and label columns; write :search in it to make it searchable on the server (e.g. where name ilike '%' || :search || '%'), and it may use other variables." },
        "required": { "type": "boolean", "description": "Queries using it wait for a value. Optional and unset: binds NULL (write `(:v is null or col = :v)`)." },
        "default": { "type": ["string", "number", "boolean", "null"], "description": "daterange: a preset (today, yesterday, last7, last30, last90, month, lastmonth, year, last365) or YYYY-MM-DD..YYYY-MM-DD." },
        "valueKind": { "type": "string", "enum": ["text", "number"], "description": "select/query: how the chosen value binds." },
        "options": { "type": "array", "items": { "anyOf": [{ "type": "string" }, { "type": "object", "properties": { "value": { "type": "string" }, "label": { "type": "string" } } }] } },
        "sql": { "type": "string", "description": "query: one read-only statement returning value (and label)." },
        "maxOptions": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "query without its own LIMIT: most options (default 100)." }
    })
}

fn obj(props: Value) -> Value {
    json!({ "type": "object", "properties": props, "additionalProperties": false })
}

fn base(extra: Value) -> Value {
    let mut p = json!({
        "dashboard": { "type": "string", "description": "Dashboard id." },
        "revision": { "type": "integer", "description": "The revision your change is based on (from get_dashboard or the last change). A dashboard changed since then is not overwritten." }
    });
    if let (Value::Object(a), Value::Object(b)) = (&mut p, extra) {
        a.extend(b);
    }
    p
}

pub(super) fn defs() -> Vec<Tool> {
    let ro = ToolAnnotations::new().read_only(true);
    let rw = ToolAnnotations::new().read_only(false).destructive(false).idempotent(false);
    let layout = json!({ "type": "array", "items": { "type": "object", "properties": { "widget": { "type": "string" }, "x": { "type": "integer" }, "y": { "type": "integer" }, "w": { "type": "integer" }, "h": { "type": "integer" } }, "required": ["widget"] } });
    vec![
        Tool::new("list_dashboards", "The dashboards of a connection: id, name, description, database, widget and variable counts, revision.", schema(json!({ "connection": { "type": "string" } }), &["connection"])).annotate(ro.clone()),
        Tool::new("get_dashboard", "A dashboard's whole definition: variables, widgets (SQL, visualization, mapping, formats, grid position), refresh, revision, and whether agents may change it.", schema(json!({ "dashboard": { "type": "string" } }), &["dashboard"])).annotate(ro.clone()),
        Tool::new(
            "preview_dashboard_query",
            "Validate and run one dashboard query (read-only, within the connection's agent limits) and inspect it as the dashboard editor does: each column's type and detected role, sample rows, and every visualization that fits, best first, \
each with a widget mapping ready for add_dashboard_widget or create_dashboard. Bind variables from `dashboard` (its variables) or `variables` (definitions not saved yet), at `values` or their defaults. purpose options tests a dropdown query (pass search in values). Pass widget to check a mapping against the result.",
            schema(
                json!({
                    "connection": { "type": "string", "description": "Not needed with dashboard." }, "database": { "type": "string" }, "dashboard": { "type": "string" },
                    "sql": { "type": "string" }, "variables": { "type": "array", "items": obj(var_props()) },
                    "values": { "type": "object", "additionalProperties": { "type": ["string", "number", "boolean", "null"] } },
                    "purpose": { "type": "string", "enum": ["widget", "options"] }, "limit": { "type": "integer", "minimum": 1 }, "widget": obj(widget_props())
                }),
                &["sql"],
            ),
        )
        .annotate(ro),
        Tool::new(
            "create_dashboard",
            "Create a dashboard on a connection, optionally with its variables and widgets in the same call. Widgets without x and y are arranged. A widget without a mapping gets the one the editor would suggest, from the columns its query returns (read with the server's PREPARE: nothing runs); one that cannot draw them is refused, naming the columns. Queries are never run.",
            schema(
                json!({
                    "connection": { "type": "string" }, "name": { "type": "string" }, "description": { "type": "string" },
                    "database": { "type": "string", "description": "The database its queries read (default: the connection's)." },
                    "refresh": { "type": "object", "properties": { "live": { "type": "boolean" }, "seconds": { "type": "integer", "enum": [10, 30, 60, 300, 900] } } },
                    "variables": { "type": "array", "items": obj(var_props()) }, "widgets": { "type": "array", "items": obj(widget_props()) }
                }),
                &["connection", "name"],
            ),
        )
        .annotate(rw.clone()),
        Tool::new(
            "update_dashboard",
            "Change a dashboard's name, description, refresh, or layout: layout moves and resizes widgets ({widget, x, y, w, h}; leave x and y out to place it), arrange: true lays every widget out again (optionally in `order`), at default widths, keeping heights.",
            schema(base(json!({ "name": { "type": "string" }, "description": { "type": "string" }, "refresh": { "type": "object", "properties": { "live": { "type": "boolean" }, "seconds": { "type": "integer" } } }, "layout": layout, "arrange": { "type": "boolean" }, "order": { "type": "array", "items": { "type": "string" } } })), &["dashboard", "revision"]),
        )
        .annotate(rw.clone()),
        Tool::new(
            "delete_dashboard",
            "Delete a dashboard. confirm must be its exact name. Recorded in AI Activity; cannot be undone from Loupe.",
            schema(base(json!({ "confirm": { "type": "string", "description": "The dashboard's name, exactly." } })), &["dashboard", "revision", "confirm"]),
        )
        .annotate(ToolAnnotations::new().read_only(false).destructive(true)),
        Tool::new("add_dashboard_widget", "Add one widget. Without at.x and at.y it takes the first free spot.", schema(base(json!({ "widget": obj(widget_props()) })), &["dashboard", "revision", "widget"])).annotate(rw.clone()),
        Tool::new(
            "update_dashboard_widget",
            "Change some settings of one widget (SQL, visualization, mapping, formats, title, position). Only the settings in changes are touched.",
            schema(base(json!({ "widget": { "type": "string", "description": "Widget id." }, "changes": obj(widget_props()) })), &["dashboard", "revision", "widget", "changes"]),
        )
        .annotate(rw.clone()),
        Tool::new("remove_dashboard_widget", "Remove one widget.", schema(base(json!({ "widget": { "type": "string" } })), &["dashboard", "revision", "widget"])).annotate(rw.clone()),
        Tool::new(
            "manage_dashboard_variables",
            "Add, change and remove a dashboard's variables (applied as remove, update, add). Refused when a widget or dropdown would use a variable that no longer exists, or dropdowns would wait on each other.",
            schema(
                base(json!({
                    "add": { "type": "array", "items": obj(var_props()) },
                    "update": { "type": "array", "items": { "type": "object", "properties": { "variable": { "type": "string", "description": "Name or id." }, "changes": obj(var_props()) }, "required": ["variable", "changes"] } },
                    "remove": { "type": "array", "items": { "type": "string" }, "description": "Names or ids." }
                })),
                &["dashboard", "revision"],
            ),
        )
        .annotate(rw),
    ]
}

const TOOLS: [&str; 10] = ["list_dashboards", "get_dashboard", "preview_dashboard_query", "create_dashboard", "update_dashboard", "delete_dashboard", "add_dashboard_widget", "update_dashboard_widget", "remove_dashboard_widget", "manage_dashboard_variables"];

fn done(cfg: &ConnConfig, op: &str, message: String, sql: Option<String>) -> Done {
    Done { conn: Some(cfg.clone()), operation: op.into(), sql, status: "ok", message: Some(message), ..Default::default() }
}

fn summary(d: &Value) -> Value {
    let n = |k: &str| d.get(k).and_then(Value::as_array).map_or(0, Vec::len);
    json!({ "id": d["id"], "name": d["name"], "description": d["description"], "database": d["database"], "widgets": n("widgets"), "variables": n("variables"), "revision": dash::revision_of(d), "updated": d["updated"] })
}

impl Agent {
    /// The dashboard tools; None for any other tool.
    pub(super) async fn dashboard_tool(&self, tool: &str, args: &Map<String, Value>, ct: &CancellationToken) -> Option<Result<(Value, Done), Fail>> {
        if !TOOLS.contains(&tool) {
            return None;
        }
        Some(self.dashboard(tool, args, ct).await)
    }

    /// A dashboard agents may see: its connection is one they can reach now.
    fn dash_of(&self, id: &str) -> Result<(Value, ConnConfig, Permission), Fail> {
        let all = dash::load(&self.m.dir()).map_err(Fail::from)?;
        let missing = || Fail::new("blocked", format!("No dashboard {id} is available to agents. list_dashboards shows the ones that are."));
        let d = all.into_iter().find(|d| d.get("id").and_then(Value::as_str) == Some(id)).ok_or_else(missing)?;
        let conn = d.get("connection").and_then(Value::as_str).unwrap_or_default().to_string();
        let (cfg, perm) = self.connection(&conn).map_err(|_| missing())?;
        Ok((d, cfg, perm))
    }

    /// Changing dashboards is allowed now. Asked before the change and again right before it is saved.
    fn may_manage(&self, cfg: &ConnConfig) -> Result<(), Fail> {
        self.current().map_err(|f| f.on(cfg))?;
        let p = self.m.policy();
        if !p.enabled || p.permission(&cfg.id) == Permission::Off {
            return Err(Fail::new("blocked", format!("Permission denied: {} is no longer available to agents.", cfg.name)).on(cfg));
        }
        if !p.dashboards {
            return Err(Fail::new("blocked", "Permission denied: managing dashboards is off. The user can allow it in Loupe → Settings → AI Access → “Allow agents to manage dashboards”.").on(cfg));
        }
        Ok(())
    }

    /// The window applies the change with the editor's model; its answer is checked here before anything is saved.
    /// A widget saved without a preview may need its query's columns (to infer or check its mapping): the window asks
    /// for them, they are read with the server's PREPARE (nothing runs; never on Production), and it applies again.
    async fn apply(&self, op: &str, current: Option<&Value>, args: &Map<String, Value>, cfg: &ConnConfig, database: &str) -> Result<Value, Fail> {
        let prod = cfg.environment.as_deref() == Some("production");
        let mut ctx = json!({ "engine": cfg.engine, "production": prod, "connection": cfg.id, "database": database, "columns": {} });
        for _ in 0..2 {
            let a = self.m.ask_ui("apply", json!({ "op": op, "dashboard": current, "args": args, "ctx": ctx })).await.map_err(|m| Fail::new("error", m).on(cfg))?;
            let Some(need) = a.get("need").and_then(Value::as_array) else { return Ok(a) };
            for n in need {
                let sql = n["sql"].as_str().unwrap_or_default().to_string();
                let cols = if prod {
                    json!({ "error": "Loupe does not read the columns of Production queries while saving.", "kind": "skipped" })
                } else {
                    let params: Vec<ParamIn> = serde_json::from_value(n["params"].clone()).unwrap_or_default();
                    let timeout_ms = self.m.policy().limits.for_env(cfg.environment.as_deref()).timeout_s as u64 * 1000;
                    let described = match self.session(cfg, Some(database).filter(|d| !d.is_empty() && *d != cfg.database)).await {
                        Ok(s) => dash::describe(&s, &sql, &params, timeout_ms).await.map_err(|e| (e.kind, e.message)),
                        Err(f) => Err(("connection", f.message)),
                    };
                    match described {
                        Ok(c) => json!(c),
                        Err((kind, message)) => json!({ "error": message, "kind": kind }),
                    }
                };
                ctx["columns"][&sql] = cols;
            }
        }
        Err(Fail::new("error", "Loupe could not read the columns of these queries.").on(cfg))
    }

    /// Save what the window answered: the same dashboard (or a new one on this connection), its SQL still only reads,
    /// based on the revision the change started from. Then open dashboards in Loupe follow.
    fn persist(&self, cfg: &ConnConfig, before: Option<&Value>, mut d: Value) -> Result<Value, Fail> {
        let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        if s(&d, "connection").as_deref() != Some(&cfg.id) || before.is_some_and(|b| s(b, "id") != s(&d, "id") || s(b, "database") != s(&d, "database")) {
            return Err(Fail::new("error", "Loupe refused the change: it would move the dashboard.").on(cfg));
        }
        for w in d.get("widgets").and_then(Value::as_array).into_iter().flatten() {
            let sql = w.get("sql").and_then(Value::as_str).unwrap_or_default();
            if w.get("viz").and_then(Value::as_str) != Some("text") {
                dash::check(&cfg.engine, sql, "widget").map_err(|e| Fail::new("error", format!("{}: {}", s(w, "title").filter(|t| !t.is_empty()).or_else(|| s(w, "id")).unwrap_or_default(), e.message)).on(cfg))?;
            }
        }
        for v in d.get("variables").and_then(Value::as_array).into_iter().flatten() {
            if let Some(sql) = v.get("sql").and_then(Value::as_str) {
                dash::check(&cfg.engine, sql, "options").map_err(|e| Fail::new("error", format!("Variable {}: {}", s(v, "name").unwrap_or_default(), e.message)).on(cfg))?;
            }
        }
        if serde_json::to_vec(&d).map_or(0, |b| b.len()) > MAX_BYTES {
            return Err(Fail::new("error", "This dashboard would be larger than 1 MB. Split it into several.").on(cfg));
        }
        self.may_manage(cfg)?;
        d["revision"] = json!(before.map_or(0, dash::revision_of));
        if before.is_some() {
            d["updated"] = json!(super::now_ms());
        }
        let saved = dash::save(&self.m.dir(), d).map_err(|e| Fail::new("error", e.message).on(cfg))?;
        self.changed_dashboards();
        Ok(saved)
    }

    fn changed_dashboards(&self) {
        if let Some(h) = self.m.handle.get() {
            let _ = h.emit("dashboards-changed", ());
        }
    }

    async fn dashboard(&self, tool: &str, args: &Map<String, Value>, ct: &CancellationToken) -> Result<(Value, Done), Fail> {
        match tool {
            "list_dashboards" => {
                let (cfg, _) = self.connection(need(args, "connection")?)?;
                let list: Vec<Value> = dash::load(&self.m.dir()).map_err(|e| Fail::from(e).on(&cfg))?.iter().filter(|d| d.get("connection").and_then(Value::as_str) == Some(&cfg.id)).map(summary).collect();
                let n = list.len();
                Ok((json!({ "dashboards": list, "manageDashboards": self.m.policy().dashboards }), Done { conn: Some(cfg), operation: "dashboards".into(), rows: Some(n as u64), status: "ok", ..Default::default() }))
            }
            "get_dashboard" => {
                let (d, cfg, _) = self.dash_of(need(args, "dashboard")?)?;
                let name = d["name"].as_str().unwrap_or_default().to_string();
                let out = json!({ "dashboard": d, "revision": dash::revision_of(&d), "connectionName": cfg.name, "environment": env_label(cfg.environment.as_deref()), "canEdit": self.m.policy().dashboards });
                Ok((out, done(&cfg, "dashboard", format!("read “{name}”"), None)))
            }
            "preview_dashboard_query" => self.preview(args, ct).await,
            "create_dashboard" => {
                let (cfg, _) = self.connection(need(args, "connection")?)?;
                self.may_manage(&cfg)?;
                let database = args.get("database").and_then(Value::as_str).map_or(cfg.database.clone(), str::to_string);
                let a = self.apply("create", None, args, &cfg, &database).await?;
                let saved = self.persist(&cfg, None, a["dashboard"].clone())?;
                Ok(self.changed(&cfg, "Create dashboard", &a, &saved))
            }
            "delete_dashboard" => {
                let (d, cfg, _) = self.dash_of(need(args, "dashboard")?)?;
                self.may_manage(&cfg)?;
                let rev = self.revision(args, &d, &cfg)?;
                let name = d["name"].as_str().unwrap_or_default();
                if args.get("confirm").and_then(Value::as_str) != Some(name) {
                    return Err(Fail::new("blocked", format!("Not deleted: confirm must be the dashboard's exact name, “{name}”.")).on(&cfg));
                }
                let id = d["id"].as_str().unwrap_or_default();
                dash::delete(&self.m.dir(), id, Some(rev)).map_err(|e| Fail::new("error", e.message).on(&cfg))?;
                self.changed_dashboards();
                Ok((json!({ "deleted": id, "name": name }), done(&cfg, "Delete dashboard", format!("deleted “{name}” ({id}) at revision {rev}"), None)))
            }
            _ => {
                let (d, cfg, _) = self.dash_of(need(args, "dashboard")?)?;
                self.may_manage(&cfg)?;
                self.revision(args, &d, &cfg)?;
                let (op, label) = match tool {
                    "update_dashboard" => ("update", "Update dashboard"),
                    "add_dashboard_widget" => ("add_widget", "Add widget"),
                    "update_dashboard_widget" => ("update_widget", "Update widget"),
                    "remove_dashboard_widget" => ("remove_widget", "Remove widget"),
                    _ => ("variables", "Variables"),
                };
                let database = d["database"].as_str().unwrap_or_default().to_string();
                let a = self.apply(op, Some(&d), args, &cfg, &database).await?;
                let saved = self.persist(&cfg, Some(&d), a["dashboard"].clone())?;
                Ok(self.changed(&cfg, label, &a, &saved))
            }
        }
    }

    /// The revision the agent's change is based on, which must be the stored one.
    fn revision(&self, args: &Map<String, Value>, d: &Value, cfg: &ConnConfig) -> Result<u64, Fail> {
        let now = dash::revision_of(d);
        match args.get("revision").and_then(Value::as_u64) {
            None => Err(Fail::new("error", format!("revision is required: the revision your change is based on (it is now {now}).")).on(cfg)),
            Some(r) if r != now => Err(Fail::new("error", format!("Conflict: this dashboard changed since revision {r} (it is now at revision {now}), by the user or another agent. Nothing was changed: read it again with get_dashboard and repeat the change on top of it.")).on(cfg)),
            Some(r) => Ok(r),
        }
    }

    /// What an agent hears back after a change, and what AI Activity records.
    fn changed(&self, cfg: &ConnConfig, label: &str, a: &Value, saved: &Value) -> (Value, Done) {
        let touched: Vec<&str> = a["widgets"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let widgets: Vec<Value> = saved["widgets"].as_array().into_iter().flatten().filter(|w| touched.contains(&w["id"].as_str().unwrap_or_default())).map(|w| json!({ "id": w["id"], "title": w["title"], "viz": w["viz"], "at": w["at"] })).collect();
        let vars: Vec<&str> = saved["variables"].as_array().into_iter().flatten().filter_map(|v| v["name"].as_str()).collect();
        let name = saved["name"].as_str().unwrap_or_default();
        let what = a["summary"].as_str().unwrap_or_default();
        // The SQL of a single widget change goes into AI Activity, as a query would.
        let sql = (widgets.len() == 1).then(|| saved["widgets"].as_array().into_iter().flatten().find(|w| w["id"] == widgets[0]["id"]).and_then(|w| w["sql"].as_str()).filter(|s| !s.is_empty()).map(str::to_string)).flatten();
        let out = json!({ "dashboard": saved["id"], "name": name, "revision": dash::revision_of(saved), "change": what, "widgets": widgets, "variables": vars, "warnings": a["warnings"] });
        (out, done(cfg, label, format!("“{name}”: {what}"), sql))
    }

    async fn preview(&self, args: &Map<String, Value>, ct: &CancellationToken) -> Result<(Value, Done), Fail> {
        let sql = need(args, "sql")?.to_string();
        let (vars, cfg, database) = match args.get("dashboard").and_then(Value::as_str) {
            Some(id) => {
                let (d, cfg, _) = self.dash_of(id)?;
                (d["variables"].clone(), cfg, d["database"].as_str().filter(|s| !s.is_empty()).map(str::to_string))
            }
            None => {
                let (cfg, _) = self.connection(need(args, "connection")?)?;
                (args.get("variables").cloned().unwrap_or(json!([])), cfg, args.get("database").and_then(Value::as_str).map(str::to_string))
            }
        };
        let purpose = args.get("purpose").and_then(Value::as_str).unwrap_or("widget");
        if purpose != "widget" && purpose != "options" {
            return Err(Fail::new("error", "purpose is widget or options.").on(&cfg));
        }
        // The same checks a dashboard run makes, before anything else: one read-only statement.
        let op = guard::classify(&cfg.engine, &sql).map(|v| v.op).unwrap_or_else(|r| r.op);
        dash::check(&cfg.engine, &sql, purpose).map_err(|e| Fail::new("blocked", e.message).on(&cfg).sql(&op, &sql))?;
        let params: Vec<ParamIn> = {
            let b = self.m.ask_ui("bind", json!({ "variables": vars, "values": args.get("values"), "sql": sql, "engine": cfg.engine, "purpose": purpose })).await.map_err(|m| Fail::new("error", m).on(&cfg).sql(&op, &sql))?;
            serde_json::from_value(b).map_err(|e| Fail::new("error", e.to_string()).on(&cfg))?
        };
        let env = self.m.policy().limits.for_env(cfg.environment.as_deref());
        let cap = args.get("limit").and_then(Value::as_u64).map_or(env.max_rows as usize, |n| (n as usize).clamp(1, env.max_rows as usize));
        let s = self.session(&cfg, database.as_deref().filter(|d| *d != cfg.database)).await?;
        let _slot = self.slot(&cfg).await?;
        let rid = uuid::Uuid::new_v4().to_string();
        let req = DashRequest { sql: sql.clone(), params, purpose: purpose.into(), limit: Some(cap) };
        let timeout_ms = env.timeout_s as u64 * 1000;
        let mut r = self.tracked(&cfg, "preview_dashboard_query", &op, Some(&sql), false, ct, dash::query(&s, &self.m.reg, &req, &rid, timeout_ms), &rid).await?;
        let cut = r.rows.len() > cap;
        r.rows.truncate(cap);
        let n = r.rows.len();
        let look = self.m.ask_ui("inspect", json!({ "result": { "columns": r.columns, "rows": r.rows }, "widget": args.get("widget"), "sql": sql })).await.map_err(|m| Fail::new("error", m).on(&cfg).sql(&op, &sql))?;
        let (sample, _) = fit(r.rows.into_iter().take(20).collect(), env.max_kb as usize * 1024);
        let mut out = json!({ "valid": true, "rowCount": n, "truncated": r.truncated || cut, "durationMs": r.ms, "sample": sample });
        if let (Value::Object(o), Value::Object(l)) = (&mut out, look) {
            o.extend(l);
        }
        Ok((out, Done { conn: Some(cfg.clone()), operation: op, sql: Some(sql), rows: Some(n as u64), status: "ok", ..Default::default() }))
    }
}
