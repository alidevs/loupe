// Just enough SQL lexing to look at a statement's top level without parsing it: where its strings, quoted names
// and comments are, which keywords sit outside parentheses, and where it ends. Rules follow each engine
// (PostgreSQL: nested block comments, dollar quoting, E'' strings; MySQL: `#` comments, backslash escapes).

pub const MAX_FRAGMENT: usize = 4000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Word,
    Quoted,
    Str,
    Num,
    Open,
    Close,
    Semi,
    Dot,
    Op,
    Comment,
    /// A string, quoted name or comment that never closes.
    Broken(&'static str),
}

struct Tok {
    kind: Kind,
    start: usize,
    end: usize,
}

struct Lexer<'a> {
    s: &'a str,
    i: usize,
    pg: bool,
}

fn word_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_' || c >= 0x80
}

impl<'a> Lexer<'a> {
    fn new(s: &'a str, pg: bool) -> Self {
        // A byte order mark that opens the text (a .sql file saved by Visual Studio or `dotnet ef migrations script`)
        // is not part of its first word.
        Lexer { s, i: if s.starts_with('\u{feff}') { 3 } else { 0 }, pg }
    }

    /// From the quote at `from`: where the quoted text ends, None when it never closes. A doubled quote is a quote.
    fn quoted(&self, from: usize, backslash: bool) -> Option<usize> {
        let b = self.s.as_bytes();
        let q = b[from];
        let mut i = from + 1;
        while i < b.len() {
            match b[i] {
                b'\\' if backslash => i += 2,
                c if c == q => {
                    if b.get(i + 1) == Some(&q) {
                        i += 2;
                    } else {
                        return Some(i + 1);
                    }
                }
                _ => i += 1,
            }
        }
        None
    }

    fn text(&self, from: usize, backslash: bool, ok: Kind, what: &'static str) -> (Kind, usize) {
        match self.quoted(from, backslash) {
            Some(e) => (ok, e),
            None => (Kind::Broken(what), self.s.len()),
        }
    }

    /// PostgreSQL's `/* ... */` nests; MySQL's ends at the first `*/`.
    fn block_comment(&self, from: usize) -> Option<usize> {
        let b = self.s.as_bytes();
        let (mut i, mut depth) = (from + 2, 1);
        while i < b.len() {
            if b[i] == b'*' && b.get(i + 1) == Some(&b'/') {
                depth -= 1;
                i += 2;
                if depth == 0 {
                    return Some(i);
                }
            } else if self.pg && b[i] == b'/' && b.get(i + 1) == Some(&b'*') {
                depth += 1;
                i += 2;
            } else {
                i += 1;
            }
        }
        None
    }

    /// `$tag$` or `$$` at `from`: the index of its closing `$`. `$1` and a lone `$` are not tags.
    fn dollar_tag(&self, from: usize) -> Option<usize> {
        let b = self.s.as_bytes();
        let mut j = from + 1;
        if b.get(j).is_some_and(|&c| word_start(c)) {
            while b.get(j).is_some_and(|&c| c.is_ascii_alphanumeric() || c == b'_' || c >= 0x80) {
                j += 1;
            }
        }
        (b.get(j) == Some(&b'$')).then_some(j)
    }
}

impl Iterator for Lexer<'_> {
    type Item = Tok;

    fn next(&mut self) -> Option<Tok> {
        let b = self.s.as_bytes();
        while b.get(self.i).is_some_and(|c| c.is_ascii_whitespace()) {
            self.i += 1;
        }
        let start = self.i;
        let c = *b.get(start)?;
        let next = b.get(start + 1).copied();
        let line_end = || b[start..].iter().position(|&x| x == b'\n').map_or(b.len(), |p| start + p);
        let (kind, end) = match c {
            // MySQL needs whitespace (or the end) after `--` for a comment: `1--1` is arithmetic, and `--(@x := 1)` runs.
            b'-' if next == Some(b'-') && (self.pg || b.get(start + 2).is_none_or(|c| c.is_ascii_whitespace() || c.is_ascii_control())) => (Kind::Comment, line_end()),
            b'#' if !self.pg => (Kind::Comment, line_end()),
            b'/' if next == Some(b'*') => match self.block_comment(start) {
                Some(e) => (Kind::Comment, e),
                None => (Kind::Broken("comment"), b.len()),
            },
            b'\'' => self.text(start, !self.pg, Kind::Str, "string"),
            b'"' if self.pg => self.text(start, false, Kind::Quoted, "quoted name"),
            b'"' => self.text(start, true, Kind::Str, "string"),
            b'`' if !self.pg => self.text(start, false, Kind::Quoted, "quoted name"),
            b'$' if self.pg => match self.dollar_tag(start) {
                Some(j) => {
                    let tag = &self.s[start..=j];
                    match self.s[j + 1..].find(tag) {
                        Some(p) => (Kind::Str, j + 1 + p + tag.len()),
                        None => (Kind::Broken("string"), b.len()),
                    }
                }
                None => (Kind::Op, start + 1),
            },
            b'(' => (Kind::Open, start + 1),
            b')' => (Kind::Close, start + 1),
            b';' => (Kind::Semi, start + 1),
            b'.' => (Kind::Dot, start + 1),
            c if c.is_ascii_digit() => {
                let mut e = start + 1;
                while b.get(e).is_some_and(|&x| x.is_ascii_alphanumeric() || x == b'_' || x == b'.') {
                    e += 1;
                }
                (Kind::Num, e)
            }
            c if word_start(c) => {
                let mut e = start + 1;
                while b.get(e).is_some_and(|&x| x.is_ascii_alphanumeric() || x == b'_' || x == b'$' || x >= 0x80) {
                    e += 1;
                }
                // E'...' is the one PostgreSQL string where a backslash escapes.
                if self.pg && e == start + 1 && matches!(c, b'e' | b'E') && b.get(e) == Some(&b'\'') {
                    self.text(e, true, Kind::Str, "string")
                } else {
                    (Kind::Word, e)
                }
            }
            _ => (Kind::Op, start + 1),
        };
        self.i = end;
        Some(Tok { kind, start, end })
    }
}

/// What the top level of one statement looks like.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Scan {
    /// The first keyword, upper case, after comments and opening parentheses; empty when there is none.
    pub first: String,
    /// A top-level LIMIT or FETCH FIRST/NEXT: the statement bounds its own rows.
    pub limit: bool,
    /// INTO, which in a SELECT creates a table or writes a file: at the top level, and on MySQL also inside parentheses,
    /// where `(SELECT … INTO OUTFILE …)` and a UNION branch `… UNION (SELECT … INTO OUTFILE …)` still write the file.
    pub into: bool,
    /// INSERT, UPDATE, DELETE or MERGE outside strings, names and comments (also FOR UPDATE: cautious on purpose).
    pub dml: bool,
    /// Where the statement text ends, in bytes: before a trailing `;` and whatever comments follow it.
    pub end: usize,
}

impl Scan {
    /// PostgreSQL can declare a cursor over it: a plain SELECT, WITH, VALUES or TABLE that writes nothing.
    pub fn cursor_ok(&self) -> bool {
        matches!(self.first.as_str(), "SELECT" | "WITH" | "VALUES" | "TABLE") && !self.dml && !self.into
    }
}

pub fn scan(engine: &str, sql: &str) -> Scan {
    let mut out = Scan { end: sql.len(), ..Scan::default() };
    let (mut depth, mut semi) = (0usize, None);
    let (mut prev_dot, mut prev_word) = (false, String::new());
    for t in Lexer::new(sql, engine == "postgres") {
        if t.kind == Kind::Comment {
            continue;
        }
        // A semicolon ends the statement only when nothing but comments follows it.
        if t.kind != Kind::Semi {
            semi = None;
        }
        let (mut dot, mut word) = (false, String::new());
        match t.kind {
            Kind::Semi if depth == 0 => {
                semi.get_or_insert(t.start);
            }
            Kind::Open => depth += 1,
            Kind::Close => depth = depth.saturating_sub(1),
            Kind::Dot => dot = true,
            Kind::Word => {
                word = sql[t.start..t.end].to_ascii_uppercase();
                if out.first.is_empty() {
                    out.first = word.clone();
                }
                // After AS or a dot a keyword is only a name: `select 1 as limit`, `t.limit`.
                if !prev_dot && prev_word != "AS" {
                    out.dml |= matches!(word.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE");
                    out.into |= word == "INTO" && (depth == 0 || engine == "mysql");
                    if depth == 0 {
                        match word.as_str() {
                            "LIMIT" => out.limit = true,
                            "FIRST" | "NEXT" if prev_word == "FETCH" => out.limit = true,
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
        (prev_dot, prev_word) = (dot, word);
    }
    if let Some(p) = semi {
        out.end = p;
    }
    out
}

/// The statement as AI Activity keeps it: every string and number becomes `?` and every comment `/* … */`, so values
/// typed into it (an email, a national id, a password, a token in a comment) are not kept, while its shape (keywords,
/// tables, columns, operators, placeholders such as `$1`, `?` and `:name`) still tells which statement it was. A MySQL
/// "string" is a value; PostgreSQL "names" and MySQL `names` are kept. Text that never closes is masked to the end.
pub fn masked(engine: &str, sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let (mut at, mut dollar_at) = (0, usize::MAX);
    for t in Lexer::new(sql, engine == "postgres") {
        out.push_str(&sql[at..t.start]);
        match t.kind {
            Kind::Comment | Kind::Broken("comment") => out.push_str("/* … */"),
            Kind::Str | Kind::Broken(_) => out.push('?'),
            // `$1` is a placeholder, not a value.
            Kind::Num if dollar_at != t.start => out.push('?'),
            _ => out.push_str(&sql[t.start..t.end]),
        }
        dollar_at = if t.kind == Kind::Op && &sql[t.start..t.end] == "$" { t.end } else { usize::MAX };
        at = t.end;
    }
    out.push_str(&sql[at..]);
    out
}

/// A dashboard variable reference `:name` outside strings, quoted names and comments.
#[derive(Debug, PartialEq, Eq)]
pub struct Placeholder {
    pub start: usize,
    pub end: usize,
    pub name: String,
}

/// Every `:name` in a statement. Not one: a PostgreSQL cast (`x::int`), MySQL's `:=`, and an array slice (`a[lo:hi]`).
pub fn placeholders(engine: &str, sql: &str) -> Vec<Placeholder> {
    let toks: Vec<Tok> = Lexer::new(sql, engine == "postgres").collect();
    let (mut out, mut bracket) = (vec![], 0usize);
    for (i, t) in toks.iter().enumerate() {
        if t.kind != Kind::Op {
            continue;
        }
        match &sql[t.start..t.end] {
            "[" => bracket += 1,
            "]" => bracket = bracket.saturating_sub(1),
            ":" if bracket == 0 => {
                let cast = i > 0 && toks[i - 1].kind == Kind::Op && toks[i - 1].end == t.start && &sql[toks[i - 1].start..toks[i - 1].end] == ":";
                let next_is_colon = toks.get(i + 1).is_some_and(|n| n.kind == Kind::Op && n.start == t.end && &sql[n.start..n.end] == ":");
                if let Some(w) = toks.get(i + 1).filter(|n| n.kind == Kind::Word && n.start == t.end) {
                    if !cast && !next_is_colon {
                        out.push(Placeholder { start: t.start, end: w.end, name: sql[w.start..w.end].to_string() });
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// A semicolon at the top of the statement before its end: more than one statement.
pub fn several(engine: &str, sql: &str) -> bool {
    let end = scan(engine, sql).end;
    Lexer::new(sql, engine == "postgres").any(|t| t.kind == Kind::Semi && t.start < end)
}

/// A MySQL executable comment (`/*!`, MariaDB `/*M!`) appears: MySQL runs what is inside it.
pub fn executable(sql: &str) -> bool {
    Lexer::new(sql, false).any(|t| t.kind == Kind::Comment && (sql[t.start..].starts_with("/*!") || sql[t.start..].starts_with("/*M!")))
}

/* MySQL write targets ----------------------------------------------------------------------------------------------
   Which tables an INSERT, REPLACE, UPDATE or DELETE changes, read from the statement's grammar (not a parser: just the
   places MySQL allows a target to be named). Anything outside the forms below is refused, never guessed: Write Mode
   must check every table a statement changes before it can promise that Roll Back undoes the change. */

/// A table as a statement names it, quotes removed: `name` or `schema.name`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableName {
    pub schema: Option<String>,
    pub name: String,
}

/// What a statement changes: a table, or (a multi-table UPDATE assigning an unqualified column) whichever of `among`
/// has that column.
#[derive(Debug, PartialEq, Eq)]
pub enum Target {
    Table(TableName),
    Column { column: String, among: Vec<TableName> },
}

struct Ref {
    table: TableName,
    alias: Option<String>,
}

const UNSURE: &str = "Could not tell which tables this statement changes";
/// After a table in a table list, words that are not its alias.
const NOT_ALIAS: [&str; 18] = ["ON", "USING", "JOIN", "INNER", "LEFT", "RIGHT", "CROSS", "STRAIGHT_JOIN", "NATURAL", "OUTER", "WHERE", "SET", "USE", "IGNORE", "FORCE", "ORDER", "LIMIT", "PARTITION"];

struct P<'a> {
    sql: &'a str,
    t: Vec<Tok>,
    i: usize,
}

impl<'a> P<'a> {
    fn new(sql: &'a str) -> Self {
        Self::with(sql, false)
    }
    fn with(sql: &'a str, pg: bool) -> Self {
        P { sql, t: Lexer::new(sql, pg).filter(|t| t.kind != Kind::Comment).collect(), i: 0 }
    }
    fn kind(&self, at: usize) -> Option<Kind> {
        self.t.get(at).map(|t| t.kind)
    }
    fn text(&self, at: usize) -> &str {
        self.t.get(at).map_or("", |t| &self.sql[t.start..t.end])
    }
    fn word(&self, at: usize) -> Option<String> {
        (self.kind(at) == Some(Kind::Word)).then(|| self.text(at).to_ascii_uppercase())
    }
    fn is(&self, w: &str) -> bool {
        self.word(self.i).as_deref() == Some(w)
    }
    fn comma(&self, at: usize) -> bool {
        self.kind(at) == Some(Kind::Op) && self.text(at) == ","
    }
    fn ident(&self, at: usize) -> Option<String> {
        match self.kind(at)? {
            Kind::Word => Some(self.text(at).to_string()),
            Kind::Quoted => {
                // A doubled quote is one quote: "a""b" and `a``b` name a"b and a`b.
                let s = self.text(at);
                let q = &s[..1];
                Some(s[1..s.len() - 1].replace(&q.repeat(2), q))
            }
            _ => None,
        }
    }
    fn skip(&mut self, words: &[&str]) {
        while self.word(self.i).is_some_and(|w| words.contains(&w.as_str())) {
            self.i += 1;
        }
    }
    fn skip_parens(&mut self) {
        if self.kind(self.i) != Some(Kind::Open) {
            return;
        }
        let mut depth = 0;
        while let Some(k) = self.kind(self.i) {
            self.i += 1;
            match k {
                Kind::Open => depth += 1,
                Kind::Close => {
                    depth -= 1;
                    if depth == 0 {
                        return;
                    }
                }
                _ => {}
            }
        }
    }
    /// `name` or `schema.name` (not consuming a `.*` after it).
    fn name(&mut self) -> Result<TableName, String> {
        let a = self.ident(self.i).ok_or_else(|| format!("{UNSURE}: expected a table name at “{}”.", self.text(self.i)))?;
        self.i += 1;
        if self.kind(self.i) == Some(Kind::Dot) {
            if let Some(b) = self.ident(self.i + 1) {
                self.i += 2;
                return Ok(TableName { schema: Some(a), name: b });
            }
        }
        Ok(TableName { schema: None, name: a })
    }
    /// A top-level word from here on.
    fn ahead(&self, w: &str) -> bool {
        let mut depth = 0usize;
        (self.i..self.t.len()).any(|k| {
            match self.t[k].kind {
                Kind::Open => depth += 1,
                Kind::Close => depth = depth.saturating_sub(1),
                _ => {}
            }
            depth == 0 && self.word(k).as_deref() == Some(w)
        })
    }
    /// A table list (`a`, `a AS x, b`, `a JOIN b ON …`) up to a top-level word in `end`. Derived tables and
    /// parenthesised joins are refused: their tables cannot be told apart from the ones they only read.
    fn refs(&mut self, end: &[&str]) -> Result<Vec<Ref>, String> {
        let mut refs = vec![];
        loop {
            if self.kind(self.i) == Some(Kind::Open) {
                return Err(format!("{UNSURE}: its table list has a subquery or a parenthesised join. Name each table directly."));
            }
            let table = self.name()?;
            if self.is("PARTITION") {
                self.i += 1;
                self.skip_parens();
            }
            let alias = if self.is("AS") {
                self.i += 1;
                let a = self.ident(self.i).ok_or_else(|| format!("{UNSURE}: expected an alias after AS."))?;
                self.i += 1;
                Some(a)
            } else {
                match self.ident(self.i) {
                    Some(a) if !self.word(self.i).is_some_and(|w| NOT_ALIAS.contains(&w.as_str()) || end.contains(&w.as_str())) => {
                        self.i += 1;
                        Some(a)
                    }
                    _ => None,
                }
            };
            refs.push(Ref { table, alias });
            // On to the next table (after a comma or JOIN), skipping ON conditions and index hints, or to the end.
            let mut depth = 0usize;
            loop {
                match self.kind(self.i) {
                    None | Some(Kind::Semi) if depth == 0 => return Ok(refs),
                    None => return Ok(refs),
                    Some(Kind::Open) => depth += 1,
                    Some(Kind::Close) => depth = depth.saturating_sub(1),
                    _ if depth == 0 && self.comma(self.i) => {
                        self.i += 1;
                        break;
                    }
                    Some(Kind::Word) if depth == 0 => {
                        let w = self.word(self.i).unwrap_or_default();
                        if end.contains(&w.as_str()) {
                            return Ok(refs);
                        }
                        if w == "JOIN" || w == "STRAIGHT_JOIN" {
                            self.i += 1;
                            break;
                        }
                    }
                    _ => {}
                }
                self.i += 1;
            }
        }
    }
    /// The targets of a multi-table DELETE (`a, b.*`), up to `end`.
    fn list(&mut self, end: &str) -> Result<Vec<TableName>, String> {
        let mut out = vec![];
        loop {
            out.push(self.name()?);
            if self.kind(self.i) == Some(Kind::Dot) && self.text(self.i + 1) == "*" {
                self.i += 2;
            }
            if self.comma(self.i) {
                self.i += 1;
            } else if self.is(end) {
                return Ok(out);
            } else {
                return Err(format!("{UNSURE}: expected , or {end} at “{}”.", self.text(self.i)));
            }
        }
    }
}

/// The table a qualifier (an alias, or a table named without one) stands for in a table list.
fn resolve(refs: &[Ref], schema: Option<&str>, q: &str) -> Result<TableName, String> {
    let hits: Vec<&Ref> = refs
        .iter()
        .filter(|r| match (schema, &r.alias) {
            (None, Some(a)) => a.eq_ignore_ascii_case(q),
            (None, None) => r.table.name.eq_ignore_ascii_case(q),
            (Some(s), None) => r.table.name.eq_ignore_ascii_case(q) && r.table.schema.as_deref().is_none_or(|x| x.eq_ignore_ascii_case(s)),
            (Some(_), Some(_)) => false,
        })
        .collect();
    match hits.as_slice() {
        [r] => Ok(TableName { schema: r.table.schema.clone().or(schema.map(str::to_string)), name: r.table.name.clone() }),
        [] => Err(format!("{UNSURE}: {q} is not one of the tables it names.")),
        _ => Err(format!("{UNSURE}: {q} could be more than one of its tables.")),
    }
}

/// The tables a MySQL INSERT, REPLACE, UPDATE or DELETE changes. Err says why they cannot be told.
pub fn my_targets(sql: &str) -> Result<Vec<Target>, String> {
    let mut p = P::new(sql);
    let verb = p.word(0).unwrap_or_default();
    p.i = 1;
    let unsure = |what: &str| format!("{UNSURE}: {what}");
    match verb.as_str() {
        "INSERT" | "REPLACE" => {
            p.skip(&["LOW_PRIORITY", "DELAYED", "HIGH_PRIORITY", "IGNORE"]);
            if p.is("INTO") {
                p.i += 1;
            }
            Ok(vec![Target::Table(p.name()?)])
        }
        "UPDATE" => {
            p.skip(&["LOW_PRIORITY", "IGNORE"]);
            let refs = p.refs(&["SET"])?;
            if !p.is("SET") {
                return Err(unsure("expected SET."));
            }
            if let [one] = refs.as_slice() {
                return Ok(vec![Target::Table(one.table.clone())]);
            }
            // Several tables: the ones whose columns SET assigns.
            p.i += 1;
            let mut out = vec![];
            loop {
                let mut parts = vec![p.ident(p.i).ok_or_else(|| unsure("expected a column after SET."))?];
                p.i += 1;
                while p.kind(p.i) == Some(Kind::Dot) {
                    parts.push(p.ident(p.i + 1).ok_or_else(|| unsure("expected a column name."))?);
                    p.i += 2;
                }
                if p.text(p.i) != "=" {
                    return Err(unsure("expected = after a column in SET."));
                }
                out.push(match parts.as_slice() {
                    [c] => Target::Column { column: c.clone(), among: refs.iter().map(|r| r.table.clone()).collect() },
                    [q, _] => Target::Table(resolve(&refs, None, q)?),
                    [s, t, _] => Target::Table(resolve(&refs, Some(s), t)?),
                    _ => return Err(unsure("a column name has too many parts.")),
                });
                let mut depth = 0usize;
                loop {
                    p.i += 1;
                    match p.kind(p.i) {
                        None => return Ok(out),
                        Some(Kind::Semi) if depth == 0 => return Ok(out),
                        Some(Kind::Open) => depth += 1,
                        Some(Kind::Close) => depth = depth.saturating_sub(1),
                        _ if depth == 0 && p.comma(p.i) => {
                            p.i += 1;
                            break;
                        }
                        Some(Kind::Word) if depth == 0 && matches!(p.word(p.i).as_deref(), Some("WHERE" | "ORDER" | "LIMIT")) => return Ok(out),
                        _ => {}
                    }
                }
            }
        }
        "DELETE" => {
            p.skip(&["LOW_PRIORITY", "QUICK", "IGNORE"]);
            let (list, refs) = if p.is("FROM") {
                p.i += 1;
                if p.ahead("USING") {
                    // DELETE FROM a, b USING a JOIN b …
                    let list = p.list("USING")?;
                    p.i += 1;
                    (list, p.refs(&["WHERE"])?)
                } else {
                    let refs = p.refs(&["WHERE", "ORDER", "LIMIT"])?;
                    if refs.len() != 1 {
                        return Err(unsure("several tables after FROM without a list of the ones to delete from."));
                    }
                    return Ok(vec![Target::Table(refs[0].table.clone())]);
                }
            } else {
                // DELETE a, b FROM a JOIN b …
                let list = p.list("FROM")?;
                p.i += 1;
                (list, p.refs(&["WHERE"])?)
            };
            list.iter().map(|t| resolve(&refs, t.schema.as_deref(), &t.name).map(Target::Table)).collect()
        }
        "WITH" => Err(unsure("a WITH clause before INSERT, UPDATE or DELETE. Move it into a subquery.")),
        _ => Err(unsure(&format!("{verb} is not INSERT, REPLACE, UPDATE or DELETE."))),
    }
}

/// What a MySQL write can do to the rows other tables reference through foreign keys, which decides which `ON DELETE` /
/// `ON UPDATE` actions can follow it.
#[derive(Debug, PartialEq, Eq)]
pub enum KeyChange {
    /// INSERT without ON DUPLICATE KEY UPDATE: adds rows, removes or changes none.
    Nothing,
    /// DELETE, and REPLACE (which deletes the rows a new one conflicts with).
    Delete,
    /// UPDATE, and INSERT … ON DUPLICATE KEY UPDATE: the columns it assigns (without their qualifiers), None when they
    /// cannot be read, so any column may change.
    Update(Option<Vec<String>>),
}

/// What a MySQL INSERT, REPLACE, UPDATE or DELETE changes, for the foreign-key actions it can set off.
pub fn my_key_change(sql: &str) -> KeyChange {
    let p = P::new(sql);
    let top = top_level(&p, 0);
    let at = |w: &[&str]| top.windows(w.len()).find(|ks| ks.iter().zip(w).all(|(&k, w)| p.is_word(k, w))).map(|ks| ks[w.len() - 1] + 1);
    match p.word(0).as_deref() {
        Some("DELETE" | "REPLACE") => KeyChange::Delete,
        Some("INSERT") => match at(&["ON", "DUPLICATE", "KEY", "UPDATE"]) {
            Some(from) => KeyChange::Update(assigned(&p, from)),
            None => KeyChange::Nothing,
        },
        Some("UPDATE") => KeyChange::Update(at(&["SET"]).and_then(|from| assigned(&p, from))),
        _ => KeyChange::Update(None),
    }
}

/// The columns of `[q.]col = expr, …` from token `from`, up to a top-level WHERE, ORDER, LIMIT or the end.
fn assigned(p: &P, from: usize) -> Option<Vec<String>> {
    let mut out = vec![];
    let mut i = from;
    loop {
        let mut col = p.ident(i)?;
        i += 1;
        while p.kind(i) == Some(Kind::Dot) {
            col = p.ident(i + 1)?;
            i += 2;
        }
        if p.text(i) != "=" {
            return None;
        }
        out.push(col);
        let mut depth = 0usize;
        loop {
            i += 1;
            match p.kind(i) {
                None | Some(Kind::Semi) if depth == 0 => return Some(out),
                None => return None,
                Some(Kind::Open) => depth += 1,
                Some(Kind::Close) => depth = depth.saturating_sub(1),
                _ if depth == 0 && p.comma(i) => {
                    i += 1;
                    break;
                }
                Some(Kind::Word) if depth == 0 && matches!(p.word(i).as_deref(), Some("WHERE" | "ORDER" | "LIMIT")) => return Some(out),
                _ => {}
            }
        }
    }
}

/* MySQL SET and USE ------------------------------------------------------------------------------------------------
   In a write transaction, SET assigns user variables (`@name = value`; what a value calls is checked like any other
   statement's, by tx::my_guard) and the session settings in SESSION_VARS, which only change how this session reads and
   writes (character sets, time zone, SQL mode, checks, limits). They last as long as the transaction's own connection.
   Settings that would change Loupe's transaction or what it reports, global and persisted ones, and settings Loupe does
   not know are refused with the reason. USE switches the transaction's default database the same way. */

/// Session settings a transaction may change: none of them ends, commits or reshapes it.
const SESSION_VARS: [&str; 40] = [
    "character_set_client", "character_set_connection", "character_set_results", "collation_connection", "time_zone", "sql_mode", "foreign_key_checks", "unique_checks",
    "sql_safe_updates", "sql_notes", "sql_warnings", "sql_quote_show_create", "group_concat_max_len", "div_precision_increment", "lc_time_names", "cte_max_recursion_depth",
    "max_execution_time", "innodb_lock_wait_timeout", "lock_wait_timeout", "sql_big_selects", "max_join_size", "explicit_defaults_for_timestamp", "information_schema_stats_expiry", "auto_increment_increment",
    "auto_increment_offset", "sql_auto_is_null", "big_tables", "optimizer_switch", "optimizer_search_depth", "default_week_format", "sort_buffer_size", "tmp_table_size",
    "max_heap_table_size", "join_buffer_size", "net_read_timeout", "net_write_timeout", "timestamp", "insert_id", "last_insert_id", "block_encryption_mode",
];
/// Settings that are refused, and why.
const TX_VARS: [(&str, &str); 9] = [
    ("autocommit", "it commits the transaction"),
    ("transaction_isolation", "it changes how transactions isolate, which Loupe's transaction began without"),
    ("tx_isolation", "it changes how transactions isolate, which Loupe's transaction began without"),
    ("transaction_read_only", "it changes whether transactions may write"),
    ("tx_read_only", "it changes whether transactions may write"),
    ("completion_type", "it changes what COMMIT and ROLLBACK do"),
    ("sql_select_limit", "Loupe sets it itself to cap the rows of each read"),
    ("sql_log_bin", "it keeps the changes out of the binary log, so replicas and point-in-time recovery would never see them"),
    ("gtid_next", "it changes how the transaction is replicated"),
];
const VARS: &str = "In a transaction, SET assigns user variables (@name = value) and session settings that do not change the transaction (character sets, time_zone, sql_mode, foreign_key_checks …).";

/// A MySQL SET Loupe runs in a transaction: what its string values name as character set or collation (checked against
/// the server's catalog, tx::my_guard), whether it changes a session setting rather than only user variables, and what
/// it does to the database's own checks (`risk`): rows written while foreign_key_checks is off are never checked
/// against their foreign keys, not even after it is turned back on, and a non-strict sql_mode stores truncated or
/// invalid values instead of refusing them. Commit keeps such rows.
#[derive(Debug, PartialEq, Eq)]
pub struct MySet {
    pub named: Vec<Collated>,
    pub session: bool,
    pub risk: Option<String>,
}

/// Character sets Loupe's own connections may use: it sends and reads text as UTF-8, so under any other the server
/// would misread every non-ASCII character of the statements it is sent (and store it so), and Loupe the results.
fn utf8_charset(name: &str) -> bool {
    let n = name.trim_matches(['\'', '"', '`']).to_ascii_lowercase();
    n == "default" || n == "utf8mb4" || n == "utf8mb3" || n == "utf8" || n.starts_with("utf8mb4_") || n.starts_with("utf8mb3_") || n.starts_with("utf8_")
}

/// What every refusal of a character set other than UTF-8 says (corrupts_text finds them by it).
const NOT_UTF8: &str = "Loupe sends and reads text as UTF-8";

fn not_utf8(what: &str, value: &str) -> String {
    format!("{what} {value}: {NOT_UTF8}, so under {value} the server would misread every non-ASCII character of the statements after it, and store it misread. Use utf8mb4.")
}

/// A SET that makes the session read and send text in a character set other than UTF-8 (MySQL SET NAMES, CHARACTER
/// SET, character_set_client / _connection / _results, collation_connection, also inside executable comments;
/// PostgreSQL client_encoding, SET NAMES): why it would corrupt text. Refused however the SQL runs.
pub fn corrupts_text(engine: &str, sql: &str) -> Option<String> {
    let said = if engine == "postgres" { pg_set(sql).and_then(Result::err) } else { my_set(&my_opened(sql)).and_then(Result::err) };
    said.filter(|m| m.contains(NOT_UTF8))
}

/// The session's character-set variables (what SET NAMES sets), upper case.
const CHARSET_VARS: [&str; 4] = ["CHARACTER_SET_CLIENT", "CHARACTER_SET_CONNECTION", "CHARACTER_SET_RESULTS", "COLLATION_CONNECTION"];

/// corrupts_text for a whole run, in order, with what reaches the session's character set through its own variables
/// and dynamic SQL: a MySQL character-set variable set from a user variable is accepted only when that variable saved
/// the session's own setting earlier in the run (`SET @old = @@character_set_client`, as mysqldump writes it), and the
/// session is never set to anything but UTF-8 meanwhile (every such SET is refused); the text a PREPARE takes (a
/// literal, or what a variable was set to), PostgreSQL set_config(), DO blocks and function bodies are read for a
/// change of character set. The first statement that would change it, with why.
pub fn corrupts_text_in(engine: &str, stmts: &[(u32, String)]) -> Option<(u32, String)> {
    let mut saved: std::collections::HashSet<String> = Default::default();
    let mut built: std::collections::HashMap<String, String> = Default::default();
    stmts.iter().find_map(|(n, sql)| {
        let why = corrupts_text(engine, sql).or_else(|| if engine == "postgres" { pg_dynamic(sql) } else { my_dynamic(sql, &mut saved, &mut built) });
        why.map(|w| (*n, w))
    })
}

/// MySQL: a PREPARE of text that changes the character set, or a character-set variable set from a user variable that
/// did not save the session's own setting. Keeps track of what each user variable holds (`saved`: the session's own
/// character set; `built`: its value as written).
fn my_dynamic(sql: &str, saved: &mut std::collections::HashSet<String>, built: &mut std::collections::HashMap<String, String>) -> Option<String> {
    if let Some((_, from)) = my_prepare(sql) {
        let text = match from {
            PrepareFrom::Text(t) => Some(t),
            PrepareFrom::Var(v) => built.get(&v).cloned(),
        };
        return text.and_then(|t| text_changes_encoding(&t));
    }
    let code = my_opened(sql);
    let p = P::new(&code);
    let set = p.is_word(0, "SET");
    let assignment = |k: usize| set && (k == 1 || p.comma(k - 1) || p.is_word(k - 1, "SESSION") || p.is_word(k - 1, "LOCAL"));
    for i in 0..p.t.len() {
        // A character-set variable set from a user variable: SET character_set_client = @old.
        if let Some(w) = p.word(i).filter(|w| CHARSET_VARS.contains(&w.as_str())) {
            let lhs = assignment(i) || (i >= 2 && p.kind(i - 1) == Some(Kind::Dot)) || (i >= 2 && p.op(i - 1, "@") && p.op(i - 2, "@"));
            let eq = if p.op(i + 1, ":") && p.op(i + 2, "=") { i + 3 } else if p.op(i + 1, "=") { i + 2 } else { continue };
            if set && lhs && p.user_var(eq) {
                let v = p.var_name(eq);
                if !saved.contains(&v) {
                    return Some(format!("SET {} = @{v}: Loupe cannot tell which character set @{v} holds, and {NOT_UTF8}. Only a variable that saved the session's own setting earlier in the same SQL (SET @{v} = @@{}) can restore it.", w.to_lowercase(), w.to_lowercase()));
                }
            }
            continue;
        }
        // A user variable assigned: SET @v = …, @v := …, … INTO @v (not the second @ of @@name).
        if !p.user_var(i) || (i > 0 && p.op(i - 1, "@") && p.tight(i - 1)) {
            continue;
        }
        let v = p.var_name(i);
        let start = if p.op(i + 2, ":") && p.op(i + 3, "=") { Some(i + 4) } else if p.op(i + 2, "=") && assignment(i) { Some(i + 3) } else { None };
        match start {
            Some(s) if s < p.t.len() => {
                let end = value(&p, s, &mut vec![]);
                let raw = code[p.t[s].start..p.t[end.max(s + 1) - 1].end].trim().trim_end_matches(';').trim_end();
                let own = raw.strip_prefix("@@").map(|r| r.to_ascii_uppercase()).is_some_and(|r| {
                    let r = r.strip_prefix("SESSION.").or_else(|| r.strip_prefix("LOCAL.")).unwrap_or(&r).to_string();
                    CHARSET_VARS.contains(&r.as_str())
                });
                if own {
                    saved.insert(v.clone());
                    built.remove(&v);
                } else {
                    saved.remove(&v);
                    built.insert(v, raw.to_string());
                }
            }
            _ if i > 0 && p.is_word(i - 1, "INTO") => {
                saved.remove(&v);
                built.remove(&v);
            }
            _ => {}
        }
    }
    None
}

/// PostgreSQL: set_config('client_encoding', …), and SQL held as text (DO blocks, function and procedure bodies,
/// PREPARE … AS) that changes the character set.
fn pg_dynamic(sql: &str) -> Option<String> {
    let w = names("postgres", sql);
    let dynamic = w.iter().any(|x| x == "SET_CONFIG") || matches!(w.first().map(String::as_str), Some("DO" | "PREPARE")) || (w.first().is_some_and(|x| x == "CREATE") && w.iter().take(6).any(|x| x == "FUNCTION" || x == "PROCEDURE"));
    if !dynamic {
        return None;
    }
    // The text after the first word: for PREPARE … AS its statement is SQL too (pg_set reads only a SET at the start).
    pg_prepare(sql).and_then(|(_, body)| corrupts_text("postgres", &body)).or_else(|| text_changes_encoding(sql))
}

/// What a run learns only as it runs (a PREPARE … FROM @var, read from the server): whether that SQL would change the
/// session's character set to something other than UTF-8, and why.
pub fn sql_changes_encoding(engine: &str, sql: &str) -> Option<String> {
    corrupts_text(engine, sql).or_else(|| text_changes_encoding(sql))
}

/// Text that, run as SQL, would change the session's character set to something other than UTF-8: SET NAMES,
/// CHARACTER SET or CHARSET, an assignment to a character-set variable or PostgreSQL's client_encoding (`= x`,
/// `TO x`, set_config(…, x)). Read loosely, for SQL that is only text here (a string a PREPARE takes, a function
/// body): a value that cannot be read as a UTF-8 name counts as a change.
fn text_changes_encoding(text: &str) -> Option<String> {
    let low = text.to_ascii_lowercase();
    let b = low.as_bytes();
    let skip = |mut k: usize| {
        while k < b.len() && (b[k].is_ascii_whitespace() || matches!(b[k], b'\'' | b'"' | b'`')) {
            k += 1;
        }
        k
    };
    let keys = [("set names", false), ("set character set", false), ("set charset", false), ("character_set_client", true), ("character_set_connection", true), ("character_set_results", true), ("collation_connection", true), ("client_encoding", true)];
    for (key, assigned) in keys {
        let mut from = 0;
        while let Some(at) = low[from..].find(key).map(|k| k + from) {
            from = at + key.len();
            if at > 0 && (b[at - 1].is_ascii_alphanumeric() || b[at - 1] == b'_') {
                continue;
            }
            let mut k = skip(from);
            if assigned {
                // `= x`, `:= x`, `TO x`, set_config's `, x`; anything else (reading @@character_set_client) changes nothing.
                let to = low[k..].starts_with("to") && b.get(k + 2).is_some_and(|c| !c.is_ascii_alphanumeric() && *c != b'_');
                k = match () {
                    _ if low[k..].starts_with(":=") => k + 2,
                    _ if low[k..].starts_with('=') || low[k..].starts_with(',') => k + 1,
                    _ if to => k + 2,
                    _ => continue,
                };
                k = skip(k);
            }
            let end = (k..b.len()).find(|&j| !(b[j].is_ascii_alphanumeric() || matches!(b[j], b'_' | b'-'))).unwrap_or(b.len());
            let value = &text[k..end];
            let name = key.trim_start_matches("set ");
            if value.is_empty() {
                return Some(format!("This SQL sets {name} as it runs, to a value Loupe cannot read, and {NOT_UTF8}: any other character set would store text misread."));
            }
            if !utf8_charset(value) && !matches!(value.to_ascii_lowercase().as_str(), "utf-8" | "unicode") {
                return Some(format!("This SQL sets {name} to {value} as it runs: {NOT_UTF8}, so under {value} the server would misread every non-ASCII character after it, and store it misread."));
            }
        }
    }
    None
}

/// What setting `var` to `value` (as written) does to the database's checks, if anything worth saying.
fn my_risk(var: &str, value: &str) -> Option<String> {
    let v = value.trim().trim_matches(['\'', '"']).to_ascii_uppercase();
    let literal = !value.trim_start().starts_with('@');
    match var {
        "foreign_key_checks" if literal && matches!(v.as_str(), "0" | "OFF" | "FALSE") => {
            Some("foreign_key_checks = 0: rows written while it is off are never checked against their foreign keys, not even after it is turned back on, and Commit keeps them.".into())
        }
        "unique_checks" if literal && matches!(v.as_str(), "0" | "OFF" | "FALSE") => Some("unique_checks = 0: InnoDB may not check the uniqueness of secondary indexes for the rows written while it is off.".into()),
        "sql_mode" if literal && v != "DEFAULT" && !v.contains("STRICT_TRANS_TABLES") && !v.contains("STRICT_ALL_TABLES") => {
            Some(format!("sql_mode = {}: without STRICT_TRANS_TABLES the server stores truncated, out-of-range or invalid values (with a warning) instead of refusing them.", value.trim()))
        }
        _ => None,
    }
}

impl P<'_> {
    fn op(&self, at: usize, s: &str) -> bool {
        self.kind(at) == Some(Kind::Op) && self.text(at) == s
    }
    /// Token `at + 1` starts where token `at` ends.
    fn tight(&self, at: usize) -> bool {
        matches!((self.t.get(at), self.t.get(at + 1)), (Some(a), Some(b)) if a.end == b.start)
    }
    /// `@name` at `at` (`@@name`, a system variable, is not one).
    fn user_var(&self, at: usize) -> bool {
        self.op(at, "@") && self.tight(at) && matches!(self.kind(at + 1), Some(Kind::Word | Kind::Quoted | Kind::Str))
    }
    fn is_word(&self, at: usize, w: &str) -> bool {
        self.word(at).as_deref() == Some(w)
    }
}

/// What in a MySQL statement changes the session it runs on, as written: a SET of any kind, an assignment to a user
/// variable (`@x := …`) or `… INTO @x`. Strings, quoted names and comments are skipped, except executable comments
/// (`/*! … */`), which MySQL runs and are read as code; reading `@x` is not a change.
pub fn my_session_change(sql: &str) -> Option<String> {
    let code = my_opened(sql);
    let p = P::new(&code);
    if p.word(0).as_deref() == Some("SET") {
        return Some("SET".into());
    }
    (0..p.t.len()).find_map(|i| {
        if p.user_var(i) && p.op(i + 2, ":") && p.tight(i + 2) && p.op(i + 3, "=") {
            Some(format!("@{} :=", p.text(i + 1)))
        } else if p.word(i).as_deref() == Some("INTO") && p.user_var(i + 1) {
            Some(format!("INTO @{}", p.text(i + 2)))
        } else {
            None
        }
    })
}

/// A MySQL statement as the server runs it: the markers of executable comments (`/*!50000 … */`, `/*M! … */`) blanked,
/// so what is inside reads as code, at the same offsets.
pub fn my_opened(sql: &str) -> String {
    let mut code = sql.to_string();
    for t in Lexer::new(sql, false).filter(|t| t.kind == Kind::Comment) {
        let c = &sql[t.start..t.end];
        let open = if c.starts_with("/*!") { 3 } else if c.starts_with("/*M!") { 4 } else { continue };
        let open = open + c[open..].bytes().take_while(u8::is_ascii_digit).count();
        code.replace_range(t.start..t.start + open, &" ".repeat(open));
        code.replace_range(t.end - 2..t.end, "  ");
    }
    code
}

/// A string value's character-set introducer (`_utf8mb4'…'`, without the underscore) and COLLATE name, as written. Both
/// are checked against the server's own catalog before the SET runs (tx::my_guard).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Collated {
    pub charset: Option<String>,
    pub collation: Option<String>,
}

/// The value of one assignment, from token `at` up to the next top-level comma or the end: its end, and what its strings
/// name as character set (an introducer just before one) or collation (COLLATE just after one).
fn value(p: &P, at: usize, named: &mut Vec<Collated>) -> usize {
    let mut depth = 0usize;
    let mut k = at;
    while k < p.t.len() {
        match p.t[k].kind {
            Kind::Open => depth += 1,
            Kind::Close => depth = depth.saturating_sub(1),
            _ if depth == 0 && p.comma(k) => break,
            Kind::Str => {
                let charset = (k > at && p.kind(k - 1) == Some(Kind::Word)).then(|| p.text(k - 1).strip_prefix('_').filter(|c| !c.is_empty()).map(str::to_string)).flatten();
                let collation = p.is_word(k + 1, "COLLATE").then(|| p.ident(k + 2)).flatten();
                if charset.is_some() || collation.is_some() {
                    named.push(Collated { charset, collation });
                }
            }
            _ => {}
        }
        k += 1;
    }
    k
}

/// A MySQL SET: Ok when Loupe runs it in a transaction (every assignment to a user variable or a setting in
/// SESSION_VARS, or SET NAMES / CHARACTER SET), Err with why not. None for any other statement.
pub fn my_set(sql: &str) -> Option<Result<MySet, String>> {
    let mut p = P::new(sql);
    if p.word(0).as_deref() != Some("SET") {
        return None;
    }
    if let Some(Kind::Broken(what)) = p.t.iter().map(|t| t.kind).find(|k| matches!(k, Kind::Broken(_))) {
        return Some(Err(format!("A {what} is not closed.")));
    }
    if let Some(k) = p.t.iter().position(|t| t.kind == Kind::Semi) {
        if k + 1 < p.t.len() {
            return Some(Err("This holds more than one statement.".into()));
        }
        p.t.truncate(k);
    }
    let n = p.t.len();
    let mut named = vec![];
    // A character set or collation, as a name or a string.
    let name_at = |p: &P, at: usize| p.ident(at).or_else(|| (p.kind(at) == Some(Kind::Str)).then(|| p.text(at).trim_matches(['\'', '"']).to_string()));
    match p.word(1).as_deref() {
        // SET NAMES cs [COLLATE c], SET CHARACTER SET cs, SET CHARSET cs: the session's character sets.
        Some(w @ ("NAMES" | "CHARACTER" | "CHARSET")) => {
            if w == "CHARACTER" && !p.is_word(2, "SET") {
                return Some(Err(format!("Expected SET after CHARACTER. {VARS}")));
            }
            let at = if w == "CHARACTER" { 3 } else { 2 };
            let Some(cs) = name_at(&p, at) else {
                return Some(Err(format!("Expected a character set after SET {w}. {VARS}")));
            };
            let (collation, end) = if p.is_word(at + 1, "COLLATE") { (name_at(&p, at + 2), at + 3) } else { (None, at + 1) };
            if end < n {
                return Some(Err(format!("SET {w} is followed by “{}”, which Loupe cannot read. {VARS}", p.text(end))));
            }
            if !utf8_charset(&cs) {
                return Some(Err(not_utf8(&format!("SET {w}"), &cs)));
            }
            if let Some(c) = collation.as_deref().filter(|c| !utf8_charset(c)) {
                return Some(Err(not_utf8(&format!("SET {w} … COLLATE"), c)));
            }
            if !cs.eq_ignore_ascii_case("DEFAULT") {
                named.push(Collated { charset: Some(cs), collation });
            }
            return Some(Ok(MySet { named, session: true, risk: None }));
        }
        Some("TRANSACTION") => return Some(Err("SET TRANSACTION changes the kind of transaction, which Loupe's transaction has begun without.".into())),
        Some(w @ ("PASSWORD" | "ROLE" | "DEFAULT" | "RESOURCE")) => return Some(Err(format!("SET {w} changes the account or its server resources, which Roll Back cannot undo."))),
        _ => {}
    }
    let (mut session, mut risks) = (false, vec![]);
    p.i = 1;
    Some(loop {
        if p.i >= n {
            break Err(format!("Expected another assignment after the last comma. {VARS}"));
        }
        // The target: @name, or a setting as SESSION name, LOCAL name, @@name, @@session.name, @@local.name or name.
        let name = if p.user_var(p.i) {
            let v = format!("@{}", p.text(p.i + 1));
            p.i += 2;
            v
        } else {
            if p.op(p.i, "@") && p.op(p.i + 1, "@") {
                p.i += 2;
                if let Some(scope) = p.word(p.i).filter(|_| p.kind(p.i + 1) == Some(Kind::Dot)) {
                    if scope != "SESSION" && scope != "LOCAL" {
                        break Err(format!("@@{}.… changes the server's settings, not only this session's, which Roll Back cannot undo.", scope.to_lowercase()));
                    }
                    p.i += 2;
                }
            } else if let Some(scope @ ("GLOBAL" | "PERSIST" | "PERSIST_ONLY")) = p.word(p.i).as_deref() {
                break Err(format!("SET {scope} changes the server's settings, not only this session's, which Roll Back cannot undo."));
            } else if p.word(p.i).is_some_and(|w| w == "SESSION" || w == "LOCAL") {
                p.i += 1;
            }
            let Some(var) = p.ident(p.i) else {
                break Err(format!("Expected a variable at “{}”. {VARS}", p.text(p.i)));
            };
            let var = var.to_ascii_lowercase();
            if let Some((_, why)) = TX_VARS.iter().find(|(v, _)| *v == var) {
                break Err(format!("SET {var}: {why}."));
            }
            if !SESSION_VARS.contains(&var.as_str()) {
                break Err(format!("SET {var}: Loupe does not know what this setting does to a transaction, so it cannot promise that Roll Back still undoes everything."));
            }
            session = true;
            p.i += 1;
            var
        };
        if p.op(p.i, ":") && p.tight(p.i) && p.op(p.i + 1, "=") {
            p.i += 2;
        } else if p.op(p.i, "=") {
            p.i += 1;
        } else {
            break Err(format!("Expected = after {name}. {VARS}"));
        }
        let start = p.i;
        let end = value(&p, p.i, &mut named);
        if end == p.i {
            break Err(format!("{name} has no value. {VARS}"));
        }
        let written = &p.sql[p.t[start].start..p.t[end - 1].end];
        if matches!(name.as_str(), "character_set_client" | "character_set_connection" | "character_set_results" | "collation_connection") && !written.trim_start().starts_with('@') && !utf8_charset(written.trim()) {
            break Err(not_utf8(&format!("SET {name} ="), written.trim()));
        }
        risks.extend(my_risk(&name, written));
        p.i = end;
        if p.i >= n {
            break Ok(MySet { named, session, risk: (!risks.is_empty()).then(|| risks.join(" ")) });
        }
        p.i += 1; // the comma
    })
}

/// A MySQL `USE name`: Ok with the database, Err with why it cannot be read. None for any other statement.
pub fn my_use(sql: &str) -> Option<Result<String, String>> {
    let p = P::new(sql);
    if p.word(0).as_deref() != Some("USE") {
        return None;
    }
    let end = p.t.iter().position(|t| t.kind == Kind::Semi).unwrap_or(p.t.len());
    Some(match p.ident(1) {
        Some(db) if !db.is_empty() && end == 2 && p.t.len() <= 3 => Ok(db),
        _ => Err("Expected USE followed by one database name.".into()),
    })
}

/// Words that never name a table where a table could follow (FROM, INTO, UPDATE…).
const NOT_TABLE: [&str; 36] = [
    "SELECT", "WITH", "SET", "WHERE", "DUAL", "OUTFILE", "DUMPFILE", "VALUES", "VALUE", "LATERAL", "IF", "ON", "USING", "JOIN", "LEFT", "RIGHT", "INNER", "CROSS", "NATURAL", "STRAIGHT_JOIN", "GROUP", "ORDER", "LIMIT", "HAVING", "WINDOW", "FOR", "UNION", "AS", "PARTITION", "LOW_PRIORITY", "IGNORE", "DELAYED", "HIGH_PRIORITY", "QUICK", "TEMPORARY", "ONLY",
];

/// The databases a MySQL statement names: `db`.`table` after FROM, JOIN, INTO, UPDATE, TABLE(S), TRUNCATE, REFERENCES,
/// CREATE INDEX … ON, RENAME … TO, and the database of CREATE / ALTER / DROP DATABASE. With whether it also names a
/// table without its database (the default database's, then). Read from the words alone: what the server decides at
/// run time (a CALL, an EXECUTE of SQL built in a variable) is not here.
pub fn my_refs(sql: &str) -> (Vec<String>, bool) {
    let opened = my_opened(sql);
    let p = P::new(&opened);
    let (mut dbs, mut bare) = (vec![], false);
    let w0 = p.word(0).unwrap_or_default();
    if matches!(w0.as_str(), "CREATE" | "ALTER" | "DROP") && matches!(p.word(1).as_deref(), Some("DATABASE" | "SCHEMA")) {
        let mut k = 2;
        while p.word(k).is_some_and(|w| matches!(w.as_str(), "IF" | "NOT" | "EXISTS")) {
            k += 1;
        }
        dbs.extend(p.ident(k));
        return (dbs, false);
    }
    let index = w0 == "CREATE" && (1..4).any(|k| p.word(k).as_deref() == Some("INDEX"));
    let mut on_seen = false;
    for k in 0..p.t.len() {
        let Some(w) = p.word(k) else { continue };
        let prev = k.checked_sub(1).and_then(|j| p.word(j)).unwrap_or_default();
        let lead = match w.as_str() {
            "FROM" | "JOIN" | "INTO" | "TABLE" | "TABLES" | "REFERENCES" | "TRUNCATE" => true,
            // Not FOR UPDATE, nor ON DUPLICATE KEY UPDATE.
            "UPDATE" => !matches!(prev.as_str(), "FOR" | "KEY"),
            "ON" if index && !on_seen => {
                on_seen = true;
                true
            }
            "TO" => w0 == "RENAME",
            _ => false,
        };
        if !lead {
            continue;
        }
        let list = matches!(w.as_str(), "FROM" | "TABLE" | "TABLES" | "TO");
        let mut j = k + 1;
        while p.word(j).is_some_and(|w| matches!(w.as_str(), "IF" | "NOT" | "EXISTS" | "LOW_PRIORITY" | "IGNORE" | "QUICK" | "TABLE")) {
            j += 1;
        }
        loop {
            let keyword = p.word(j).is_some_and(|w| NOT_TABLE.contains(&w.as_str()));
            let Some(a) = p.ident(j).filter(|_| !keyword) else { break };
            if p.kind(j + 1) == Some(Kind::Dot) && p.ident(j + 2).is_some() {
                dbs.push(a);
                j += 3;
            } else if p.kind(j + 1) == Some(Kind::Open) && matches!(w.as_str(), "FROM" | "JOIN") {
                break; // a function (JSON_TABLE(…)), not a table
            } else {
                bare = true;
                j += 1;
            }
            if !list {
                break;
            }
            // An alias, then a comma for the next table of the list.
            if p.word(j).as_deref() == Some("AS") {
                j += 2;
            } else if p.ident(j).is_some() && !p.word(j).is_some_and(|w| NOT_TABLE.contains(&w.as_str()) || NOT_ALIAS.contains(&w.as_str())) && !p.comma(j) {
                j += 1;
            }
            if !p.comma(j) {
                break;
            }
            j += 1;
        }
    }
    dbs.sort_by_key(|d| d.to_lowercase());
    dbs.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    (dbs, bare)
}

/// PostgreSQL settings a transaction may not change: they would change the transaction itself, or remove the server's
/// own limit on how long Loupe's transaction may sit idle.
const PG_TX_VARS: [&str; 4] = ["TRANSACTION_ISOLATION", "TRANSACTION_READ_ONLY", "TRANSACTION_DEFERRABLE", "IDLE_IN_TRANSACTION_SESSION_TIMEOUT"];

/// A PostgreSQL SET or RESET in a transaction: Ok when it only changes the transaction's own session (search_path, time
/// zone, a role, constraint timing …), which closes with the transaction, with what it does to the database's checks if
/// anything (`session_replication_role` other than origin stops foreign keys and triggers from firing); Err with why
/// not. None for any other statement.
pub fn pg_set(sql: &str) -> Option<Result<Option<String>, String>> {
    let w = words("postgres", sql, 4);
    let w: Vec<&str> = w.iter().map(String::as_str).collect();
    let (verb, rest) = match w.as_slice() {
        [v @ ("SET" | "RESET"), rest @ ..] => (*v, rest),
        _ => return None,
    };
    let rest = match rest {
        ["SESSION" | "LOCAL", r @ ..] if !matches!(r.first(), Some(&"CHARACTERISTICS" | &"AUTHORIZATION")) => r,
        r => r,
    };
    // The value as written: what follows the setting's name and its TO or =.
    let p = P::with(sql, true);
    let at = (0..p.t.len()).find(|&k| rest.first().is_some_and(|n| p.word(k).as_deref() == Some(n))).unwrap_or(p.t.len());
    let from = (at + 1..p.t.len()).find(|&k| p.is_word(k, "TO") || p.op(k, "=")).map_or(at + 1, |k| k + 1);
    let upto = p.t.iter().position(|t| t.kind == Kind::Semi).unwrap_or(p.t.len());
    let value = if from < upto { p.sql[p.t[from].start..p.t[upto - 1].end].trim_matches(['\'', '"']).to_ascii_lowercase() } else { String::new() };
    Some(match rest {
        ["TRANSACTION", ..] | ["SESSION", "CHARACTERISTICS", ..] => Err(format!("{verb} TRANSACTION changes the kind of transaction, which Loupe's transaction has begun without.")),
        ["ALL", ..] if verb == "RESET" => Err("RESET ALL would also reset the server's limit on how long Loupe's transaction may sit idle.".into()),
        [name, ..] if PG_TX_VARS.contains(name) => Err(format!("{verb} {} changes Loupe's transaction, or the server's limit on how long it may sit idle.", name.to_ascii_lowercase())),
        ["CLIENT_ENCODING" | "NAMES", ..] if verb == "SET" && !matches!(value.as_str(), "utf8" | "utf-8" | "unicode" | "default") => Err(format!(
            "SET {} {value}: {NOT_UTF8}, so under {value} the server would misread every non-ASCII character of the statements after it, and store it misread.",
            rest[0].to_ascii_lowercase()
        )),
        ["SESSION_REPLICATION_ROLE", ..] if verb == "SET" && !matches!(value.as_str(), "origin" | "default") => {
            Ok(Some(format!("session_replication_role = {value}: foreign keys and ordinary triggers do not fire for the rows written while it is set, and Commit keeps them.")))
        }
        [] => Err(format!("Expected a setting after {verb}.")),
        _ => Ok(None),
    })
}

/* PostgreSQL temporary tables --------------------------------------------------------------------------------------
   `CREATE TEMP TABLE name (columns) [ON COMMIT DROP]` in a write transaction: the table belongs to the transaction's
   own session and goes with it. Only a column list of plain types and simple constraints is accepted, so creating the
   table reads, locks and runs nothing else: no table copied (AS, LIKE, INHERITS, PARTITION OF), no foreign key (it
   adds triggers to the table it references), no expression to evaluate (DEFAULT takes a literal; no CHECK or
   GENERATED). Everything else is refused with the reason. */

const TEMP: &str = "In a transaction, Loupe creates temporary tables written as CREATE TEMP TABLE name (column type [NOT NULL | NULL | DEFAULT literal | PRIMARY KEY | UNIQUE | COLLATE name], …, [PRIMARY KEY (…) | UNIQUE (…)]) [ON COMMIT DROP].";
/// After a column's type, the words that start a column constraint.
const COLUMN_RULES: [&str; 11] = ["NOT", "NULL", "PRIMARY", "UNIQUE", "DEFAULT", "COLLATE", "CONSTRAINT", "REFERENCES", "CHECK", "GENERATED", "COMPRESSION"];

/// A PostgreSQL temporary table Loupe may create in a write transaction.
#[derive(Debug, PartialEq, Eq)]
pub struct TempTable {
    /// As PostgreSQL stores it: an unquoted name folded to lower case (ASCII only, as the server does), a quoted one exactly.
    pub name: String,
}

impl P<'_> {
    /// A PostgreSQL name as the server stores it.
    fn pg_ident(&self, at: usize) -> Option<String> {
        match self.kind(at)? {
            Kind::Word => Some(self.text(at).to_ascii_lowercase()),
            Kind::Quoted => Some(self.text(at)).filter(|s| s.len() > 2).map(|s| s[1..s.len() - 1].replace("\"\"", "\"")),
            _ => None,
        }
    }
    /// A few tokens of source from `at`, for a message.
    fn near(&self, at: usize) -> String {
        match self.t.get(at) {
            Some(a) => self.sql[a.start..self.t[(at + 2).min(self.t.len() - 1)].end].to_string(),
            None => "the end".into(),
        }
    }
    /// `(name, …)`, as a table constraint lists its columns.
    fn pg_names(&mut self) -> Result<(), String> {
        if self.kind(self.i) != Some(Kind::Open) {
            return Err(format!("Expected a list of columns at “{}”. {TEMP}", self.near(self.i)));
        }
        self.i += 1;
        loop {
            self.pg_ident(self.i).ok_or_else(|| format!("Expected a column name at “{}”. {TEMP}", self.near(self.i)))?;
            self.i += 1;
            if self.kind(self.i) == Some(Kind::Close) {
                self.i += 1;
                return Ok(());
            }
            if !self.comma(self.i) {
                return Err(format!("Expected , or ) at “{}”. {TEMP}", self.near(self.i)));
            }
            self.i += 1;
        }
    }
    /// One element of the column list: a column with its type and constraints, or a PRIMARY KEY or UNIQUE constraint.
    fn temp_element(&mut self) -> Result<(), String> {
        let refused = |what: &str, why: &str| Err(format!("{what} is not supported in a temporary table Loupe creates: {why}. {TEMP}"));
        if self.is("CONSTRAINT") {
            self.pg_ident(self.i + 1).ok_or_else(|| format!("Expected a constraint name after CONSTRAINT. {TEMP}"))?;
            self.i += 2;
        }
        match self.word(self.i).as_deref() {
            Some("PRIMARY") if self.is_word(self.i + 1, "KEY") => {
                self.i += 2;
                return self.pg_names();
            }
            Some("UNIQUE") => {
                self.i += 1;
                return self.pg_names();
            }
            Some("FOREIGN") => return refused("FOREIGN KEY", "a foreign key adds triggers to the table it references"),
            Some(w @ ("CHECK" | "EXCLUDE")) => return refused(w, "only PRIMARY KEY and UNIQUE table constraints are"),
            Some("LIKE") => return refused("LIKE", "it copies another table's definition; list the columns instead"),
            _ => {}
        }
        let col = self.pg_ident(self.i).ok_or_else(|| format!("Expected a column name at “{}”. {TEMP}", self.near(self.i)))?;
        self.i += 1;
        // The type: words, quoted names and dots (`double precision`, `timestamp(3) with time zone`, `public.mood`),
        // with `(n[, m])` and `[]`.
        let start = self.i;
        loop {
            match self.kind(self.i) {
                Some(Kind::Word) if !self.word(self.i).is_some_and(|w| COLUMN_RULES.contains(&w.as_str())) => self.i += 1,
                Some(Kind::Quoted | Kind::Dot) => self.i += 1,
                Some(Kind::Open) if self.i > start => {
                    self.i += 1;
                    loop {
                        if self.kind(self.i) != Some(Kind::Num) {
                            return Err(format!("The type of {col} takes numbers in parentheses, not “{}”. {TEMP}", self.near(self.i)));
                        }
                        self.i += 1;
                        if self.kind(self.i) == Some(Kind::Close) {
                            self.i += 1;
                            break;
                        }
                        if !self.comma(self.i) {
                            return Err(format!("Expected , or ) in the type of {col} at “{}”. {TEMP}", self.near(self.i)));
                        }
                        self.i += 1;
                    }
                }
                Some(Kind::Op) if self.i > start && self.text(self.i) == "[" => {
                    self.i += 1 + (self.kind(self.i + 1) == Some(Kind::Num)) as usize;
                    if !self.op(self.i, "]") {
                        return Err(format!("Expected ] in the type of {col}. {TEMP}"));
                    }
                    self.i += 1;
                }
                _ => break,
            }
        }
        if self.i == start || self.kind(start) == Some(Kind::Dot) {
            return Err(format!("Column {col} has no type. {TEMP}"));
        }
        loop {
            match self.word(self.i).as_deref() {
                Some("NOT") if self.is_word(self.i + 1, "NULL") => self.i += 2,
                Some("PRIMARY") if self.is_word(self.i + 1, "KEY") => self.i += 2,
                Some("NULL" | "UNIQUE") => self.i += 1,
                Some("CONSTRAINT") if self.pg_ident(self.i + 1).is_some() => self.i += 2,
                Some("COLLATE") => {
                    self.pg_ident(self.i + 1).ok_or_else(|| format!("Expected a collation name after COLLATE in {col}. {TEMP}"))?;
                    self.i += 2;
                    if self.kind(self.i) == Some(Kind::Dot) {
                        self.pg_ident(self.i + 1).ok_or_else(|| format!("Expected a collation name after COLLATE in {col}. {TEMP}"))?;
                        self.i += 2;
                    }
                }
                Some("DEFAULT") => {
                    let at = self.i + 1 + (self.op(self.i + 1, "-") && self.kind(self.i + 2) == Some(Kind::Num)) as usize;
                    let literal = matches!(self.kind(at), Some(Kind::Str | Kind::Num)) || (at == self.i + 1 && matches!(self.word(at).as_deref(), Some("NULL" | "TRUE" | "FALSE")));
                    // The literal must end the default: `DEFAULT 1 + f()` and `DEFAULT 'x'::t` are expressions.
                    if !literal || matches!(self.kind(at + 1), Some(Kind::Op | Kind::Open | Kind::Dot)) && !self.comma(at + 1) {
                        return Err(format!("The DEFAULT of {col}, “{}”, is not a literal. A temporary table Loupe creates takes literal defaults only (a string, a number, NULL, TRUE or FALSE), so creating it runs nothing. {TEMP}", self.near(self.i + 1)));
                    }
                    self.i = at + 1;
                }
                Some("REFERENCES") => return refused("REFERENCES", "a foreign key adds triggers to the table it references"),
                Some(w @ ("CHECK" | "GENERATED")) => return refused(w, "an expression or a sequence would run"),
                _ => return Ok(()),
            }
        }
    }
}

/// The table a PostgreSQL INSERT, UPDATE or DELETE names as its target, as name parts the way the server stores them
/// (`["teams"]`, `["public", "teams"]`), for the server to resolve. None when the statement does not start with one of
/// them (a WITH, whose CTEs may write other tables) or names its target in a way not read here: the target is then
/// unknown, never guessed.
pub fn pg_write_target(sql: &str) -> Option<Vec<String>> {
    let mut p = P::with(sql, true);
    p.i = match p.word(0)?.as_str() {
        "INSERT" if p.is_word(1, "INTO") => 2,
        "DELETE" if p.is_word(1, "FROM") => 2,
        "UPDATE" => 1,
        _ => return None,
    };
    if p.is("ONLY") && p.kind(p.i + 1) != Some(Kind::Dot) {
        p.i += 1;
    }
    let mut parts = vec![p.pg_ident(p.i)?];
    while p.kind(p.i + 1) == Some(Kind::Dot) {
        p.i += 2;
        parts.push(p.pg_ident(p.i)?);
    }
    Some(parts)
}

/// A PostgreSQL `CREATE [LOCAL] TEMP[ORARY] …`: Ok with the table when it is one Loupe creates in a transaction (see
/// TEMP), Err with why not. None for any other statement, permanent CREATE TABLE included.
pub fn pg_temp_table(sql: &str) -> Option<Result<TempTable, String>> {
    let mut p = P::with(sql, true);
    if !p.is_word(0, "CREATE") {
        return None;
    }
    p.i = 1;
    let global = p.is("GLOBAL");
    if global || p.is("LOCAL") {
        p.i += 1;
    }
    if !(p.is("TEMP") || p.is("TEMPORARY")) {
        return None;
    }
    p.i += 1;
    if let Some(Kind::Broken(what)) = p.t.iter().map(|t| t.kind).find(|k| matches!(k, Kind::Broken(_))) {
        return Some(Err(format!("A {what} is not closed.")));
    }
    if let Some(k) = p.t.iter().position(|t| t.kind == Kind::Semi) {
        if k + 1 < p.t.len() {
            return Some(Err("This holds more than one statement.".into()));
        }
        p.t.truncate(k);
    }
    Some((|| {
        if global {
            return Err(format!("GLOBAL TEMPORARY is deprecated in PostgreSQL: write CREATE TEMP TABLE. {TEMP}"));
        }
        if !p.is("TABLE") {
            return Err(format!("CREATE TEMP {}: in a transaction Loupe holds, only temporary tables are created this way. {TEMP}", p.text(p.i)));
        }
        p.i += 1;
        if p.is("IF") && p.is_word(p.i + 1, "NOT") && p.is_word(p.i + 2, "EXISTS") {
            p.i += 3;
        }
        let mut name = p.pg_ident(p.i).ok_or_else(|| format!("Expected the table's name at “{}”. {TEMP}", p.near(p.i)))?;
        p.i += 1;
        if p.kind(p.i) == Some(Kind::Dot) {
            if name != "pg_temp" {
                return Err(format!("A temporary table belongs to the session's own schema: name it without “{name}.”. {TEMP}"));
            }
            name = p.pg_ident(p.i + 1).ok_or_else(|| format!("Expected the table's name after pg_temp. {TEMP}"))?;
            p.i += 2;
        }
        match p.word(p.i).as_deref() {
            Some("AS") => return Err(format!("CREATE TEMP TABLE … AS runs a query to fill the table: list its columns, then fill it with INSERT INTO {name} SELECT …. {TEMP}")),
            Some(w @ ("OF" | "PARTITION")) => return Err(format!("CREATE TEMP TABLE {name} {w} … is not a column list. {TEMP}")),
            _ => {}
        }
        if p.kind(p.i) != Some(Kind::Open) {
            return Err(format!("Expected the column list after {name}. {TEMP}"));
        }
        p.i += 1;
        if p.kind(p.i) == Some(Kind::Close) {
            p.i += 1;
        } else {
            loop {
                p.temp_element()?;
                if p.comma(p.i) {
                    p.i += 1;
                } else if p.kind(p.i) == Some(Kind::Close) {
                    p.i += 1;
                    break;
                } else if p.i >= p.t.len() {
                    return Err(format!("The column list is not closed. {TEMP}"));
                } else {
                    return Err(format!("“{}” is not supported in a temporary table Loupe creates. {TEMP}", p.near(p.i)));
                }
            }
        }
        if p.is("ON") && p.is_word(p.i + 1, "COMMIT") && p.is_word(p.i + 2, "DROP") {
            p.i += 3;
        }
        if p.i < p.t.len() {
            return Err(format!("“{}” after the column list is not supported (only ON COMMIT DROP is). {TEMP}", p.near(p.i)));
        }
        Ok(TempTable { name })
    })())
}

impl P<'_> {
    /// The name of the user variable `@name` at `at` (see user_var), lower case.
    fn var_name(&self, at: usize) -> String {
        let t = self.text(at + 1);
        match self.kind(at + 1) {
            Some(Kind::Word) => t.to_lowercase(),
            _ => t[1..t.len() - 1].to_lowercase(),
        }
    }
}

/// The token positions at the top level of a statement (outside parentheses) from `from` on.
fn top_level(p: &P, from: usize) -> Vec<usize> {
    let mut depth = 0usize;
    let mut out = vec![];
    for (k, t) in p.t.iter().enumerate().skip(from) {
        match t.kind {
            Kind::Open => depth += 1,
            Kind::Close => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(k),
            _ => {}
        }
    }
    out
}

/// Every `name(` or `schema.name(` in a MySQL statement: what could be a call to a stored function.
pub fn my_calls(sql: &str) -> Vec<TableName> {
    calls("mysql", sql)
}

/// Every `name(` or `schema.name(` in a statement of either engine: what could be a function call. PostgreSQL also
/// calls a one-argument function written as an attribute of a value in parentheses or an array element:
/// `(1234).pg_cancel_backend` and `(a[1]).f` are `pg_cancel_backend(1234)` and `f(a[1])`.
pub fn calls(engine: &str, sql: &str) -> Vec<TableName> {
    let pg = engine == "postgres";
    let p = P::with(sql, pg);
    (0..p.t.len())
        .filter_map(|k| {
            let dotted = k >= 2 && p.kind(k - 1) == Some(Kind::Dot);
            let call = p.kind(k + 1) == Some(Kind::Open);
            let attribute = pg && dotted && (p.kind(k - 2) == Some(Kind::Close) || p.op(k - 2, "]"));
            if !call && !attribute {
                return None;
            }
            let name = p.ident(k)?;
            let schema = (call && dotted).then(|| p.ident(k - 2)).flatten();
            Some(TableName { schema, name })
        })
        .collect()
}

/// A PostgreSQL Unicode-escaped name, `U&"…"` (with or without UESCAPE): the server decodes its escapes, so the name
/// it calls is not the one written. Strings (`U&'…'`) are values and do not count.
pub fn pg_unicode_name(sql: &str) -> bool {
    let p = P::with(sql, true);
    (0..p.t.len()).any(|k| p.word(k).as_deref() == Some("U") && p.tight(k) && p.op(k + 1, "&") && p.tight(k + 1) && p.kind(k + 2) == Some(Kind::Quoted))
}

/// The statement's first `n` words, upper case, comments skipped.
pub fn words(engine: &str, sql: &str, n: usize) -> Vec<String> {
    Lexer::new(sql, engine == "postgres").filter(|t| t.kind == Kind::Word).take(n).map(|t| sql[t.start..t.end].to_ascii_uppercase()).collect()
}

/// A statement's words (upper case) and quoted names (quotes removed, case kept), in order; comments and strings are
/// skipped. What names a savepoint or a prepared statement.
pub fn names(engine: &str, sql: &str) -> Vec<String> {
    let p = P::with(sql, engine == "postgres");
    (0..p.t.len())
        .filter_map(|k| match p.kind(k)? {
            Kind::Word => p.word(k),
            Kind::Quoted => {
                let s = p.text(k);
                let q = &s[..1];
                Some(s[1..s.len() - 1].replace(&q.repeat(2), q))
            }
            _ => None,
        })
        .collect()
}

/// A MySQL SET of the session's autocommit (`autocommit`, `SESSION autocommit`, `@@autocommit`, `@@session.autocommit`
/// and the LOCAL spellings): Some(Some(on)) for a literal value, Some(None) for any other (a variable, an expression,
/// DEFAULT). None when the statement does not set it. Executable comments are read as code.
pub fn my_autocommit(sql: &str) -> Option<Option<bool>> {
    let code = my_opened(sql);
    let p = P::new(&code);
    if !p.is_word(0, "SET") {
        return None;
    }
    let n = p.t.iter().position(|t| t.kind == Kind::Semi).unwrap_or(p.t.len());
    (1..n).find_map(|k| {
        if !p.is_word(k, "AUTOCOMMIT") {
            return None;
        }
        // A user variable (@autocommit), a qualified name other than @@session. / @@local., or GLOBAL / PERSIST.
        let user = p.op(k - 1, "@") && !p.op(k.wrapping_sub(2), "@");
        let scoped = p.kind(k - 1) == Some(Kind::Dot) && !matches!(p.word(k - 2).as_deref(), Some("SESSION" | "LOCAL"));
        if user || scoped || matches!(p.word(k - 1).as_deref(), Some("GLOBAL" | "PERSIST" | "PERSIST_ONLY")) {
            return None;
        }
        let v = if p.op(k + 1, "=") {
            k + 2
        } else if p.op(k + 1, ":") && p.op(k + 2, "=") {
            k + 3
        } else {
            return None;
        };
        let alone = v + 1 >= n || p.comma(v + 1);
        let value = p.text(v).trim_matches(['\'', '"']).to_ascii_uppercase();
        Some(match value.as_str() {
            "1" | "ON" | "TRUE" if alone => Some(true),
            "0" | "OFF" | "FALSE" if alone => Some(false),
            _ => None,
        })
    })
}

/// Where a MySQL PREPARE takes its statement from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareFrom {
    /// A string literal, as written (quotes included).
    Text(String),
    /// A user variable, lower case (MySQL compares their names so).
    Var(String),
}

/// A MySQL `PREPARE name FROM 'text'` or `PREPARE name FROM @var`: the statement's name (lower case) and where its SQL
/// comes from. None for anything else.
pub fn my_prepare(sql: &str) -> Option<(String, PrepareFrom)> {
    let code = my_opened(sql);
    let p = P::new(&code);
    if !p.is_word(0, "PREPARE") || !p.is_word(2, "FROM") {
        return None;
    }
    let name = p.ident(1)?.to_lowercase();
    if p.user_var(3) {
        return Some((name, PrepareFrom::Var(p.var_name(3))));
    }
    (p.kind(3) == Some(Kind::Str)).then(|| (name, PrepareFrom::Text(p.text(3).to_string())))
}

/// A PostgreSQL `PREPARE name [(types)] AS statement`: the name (lower case unless quoted) and the statement's text.
pub fn pg_prepare(sql: &str) -> Option<(String, String)> {
    let mut p = P::with(sql, true);
    if !p.is_word(0, "PREPARE") || p.is_word(1, "TRANSACTION") {
        return None;
    }
    let name = match p.kind(1)? {
        Kind::Word => p.text(1).to_lowercase(),
        _ => p.ident(1)?,
    };
    p.i = 2;
    p.skip_parens();
    (p.is("AS") && p.i + 1 < p.t.len()).then(|| (name, sql[p.t[p.i + 1].start..].to_string()))
}

/// A script cut at its top-level semicolons, each statement with its own (for tests: the editor splits scripts itself).
#[cfg(test)]
pub fn split(engine: &str, sql: &str) -> Vec<String> {
    let mut out = vec![];
    let mut from = 0;
    for t in Lexer::new(sql, engine == "postgres").filter(|t| t.kind == Kind::Semi) {
        out.push(sql[from..t.end].to_string());
        from = t.end;
    }
    out.push(sql[from..].to_string());
    out.retain(|s| !s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}').is_empty());
    out
}

/// A filter-bar condition is spliced into `WHERE ( ... )`, so it must be one expression: no `;`, no comments,
/// parentheses and quotes closed and never closing more than they opened. Err is (1-based character offset, message).
pub fn check_fragment(engine: &str, frag: &str) -> Result<(), (usize, String)> {
    let at = |byte: usize| frag[..byte].chars().count() + 1;
    if frag.trim().is_empty() {
        return Err((1, "The condition is empty.".into()));
    }
    if frag.chars().count() > MAX_FRAGMENT {
        return Err((MAX_FRAGMENT + 1, format!("The condition is longer than {MAX_FRAGMENT} characters.")));
    }
    let mut open = vec![];
    for t in Lexer::new(frag, engine == "postgres") {
        match t.kind {
            Kind::Semi => return Err((at(t.start), "A condition is a single expression. Remove the semicolon.".into())),
            Kind::Comment => return Err((at(t.start), "Comments are not allowed in a condition.".into())),
            Kind::Broken(what) => return Err((at(t.start), format!("This {what} is never closed."))),
            Kind::Open => open.push(t.start),
            Kind::Close if open.pop().is_none() => return Err((at(t.start), "This closing parenthesis has no opening one.".into())),
            _ => {}
        }
    }
    match open.pop() {
        Some(p) => Err((at(p), "This opening parenthesis is never closed.".into())),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PG: &str = "postgres";
    const MY: &str = "mysql";

    #[test]
    fn character_sets_that_would_store_text_misread() {
        for sql in [
            "SET NAMES latin1",
            "set names 'cp1251' collate cp1251_general_ci",
            "SET CHARACTER SET latin1",
            "SET CHARSET ascii",
            "SET character_set_client = latin1",
            "SET SESSION character_set_results = 'latin1'",
            "SET @@session.character_set_connection = latin1",
            "SET collation_connection = latin1_swedish_ci",
            "SET NAMES utf8mb4 COLLATE latin1_swedish_ci",
            "/*!40101 SET NAMES latin1 */",
            "/*!40101 SET NAMES latin1 */;",
        ] {
            assert!(corrupts_text(MY, sql).is_some_and(|m| m.contains("misread")), "{sql}");
        }
        for sql in ["SET NAMES utf8mb4", "SET NAMES utf8", "SET NAMES DEFAULT", "/*!40101 SET NAMES utf8mb4 */", "SET character_set_client = @old_client", "SET foreign_key_checks = 0", "SET @a = 'latin1'", "select 'SET NAMES latin1'"] {
            assert_eq!(corrupts_text(MY, sql), None, "{sql}");
        }
        for sql in ["SET client_encoding TO 'LATIN1'", "set client_encoding = 'win1252'", "SET NAMES 'SQL_ASCII'", "SET SESSION client_encoding = latin1"] {
            assert!(corrupts_text(PG, sql).is_some(), "{sql}");
        }
        for sql in ["SET client_encoding = 'UTF8'", "SET NAMES 'utf-8'", "RESET client_encoding", "SET search_path = app"] {
            assert_eq!(corrupts_text(PG, sql), None, "{sql}");
        }
    }

    #[test]
    fn character_sets_restored_through_variables_or_dynamic_sql() {
        let run = |engine: &str, sql: &str| {
            let stmts: Vec<(u32, String)> = split(engine, sql).into_iter().enumerate().map(|(i, s)| (i as u32 + 1, s)).collect();
            corrupts_text_in(engine, &stmts).map(|(n, _)| n)
        };
        // mysqldump's header and footer: the session's own setting saved, then restored from the variable.
        let dump = "/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\n/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;\n/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;\n/*!50503 SET NAMES utf8mb4 */;\nINSERT INTO t VALUES ('é');\n/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;\n/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;\n/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;";
        assert_eq!(run(MY, dump), None);
        assert_eq!(run(MY, "SET @old := @@session.character_set_client; SET @@session.character_set_client = @old"), None);
        for (sql, at) in [
            ("SET @c = 'latin1'; SET character_set_client = @c", 2),
            ("SET character_set_client = @never_set", 1),
            ("SET @a = 1, character_set_client = @a", 1),
            ("SET @@session.character_set_results = @x", 1),
            ("SET SESSION collation_connection := @x", 1),
            ("SET @old = @@character_set_client; SET @old = 'latin1'; SET character_set_client = @old", 3),
            ("SET @old = @@character_set_client; SELECT 'latin1' INTO @old; SET character_set_client = @old", 3),
            ("SET @old = @@character_set_client; SET @@character_set_client = @OLD_cs", 2),
            ("SET @q = 'SET NAMES latin1'; PREPARE s FROM @q; EXECUTE s", 2),
            ("SET @q = CONCAT('SET NAMES ', @cs); PREPARE s FROM @q", 2),
            ("SET @q = CONCAT('SET character_set_client = ', 'latin1'); PREPARE s FROM @q", 2),
            ("PREPARE s FROM 'SET character_set_results = latin1'", 1),
            ("/*!40101 SET character_set_client = @unknown */", 1),
        ] {
            assert_eq!(run(MY, sql), Some(at), "{sql}");
        }
        for sql in [
            "SET @q = CONCAT('ALTER TABLE t ADD c INT'); PREPARE s FROM @q; EXECUTE s",
            "SET @q = 'SET NAMES utf8mb4'; PREPARE s FROM @q",
            "SELECT @@character_set_client",
            "SELECT * FROM t WHERE character_set_client = @x",
            "INSERT INTO notes VALUES ('SET NAMES latin1')",
            "ALTER TABLE t CONVERT TO CHARACTER SET latin1",
        ] {
            assert_eq!(run(MY, sql), None, "{sql}");
        }
        for (sql, at) in [
            ("select set_config('client_encoding', 'LATIN1', false)", 1),
            ("select 1; select set_config('client_encoding', current_setting('app.enc'), false)", 2),
            ("DO $$ BEGIN SET client_encoding = 'LATIN1'; END $$", 1),
            ("DO $$ BEGIN EXECUTE 'SET client_encoding TO ' || quote_literal(enc); END $$", 1),
            ("CREATE OR REPLACE FUNCTION f() RETURNS void AS $$ SET client_encoding = 'WIN1252' $$ LANGUAGE sql", 1),
            ("CREATE FUNCTION f() RETURNS void SET client_encoding TO 'LATIN1' AS $$ select 1 $$ LANGUAGE sql", 1),
        ] {
            assert_eq!(run(PG, sql), Some(at), "{sql}");
        }
        for sql in ["select set_config('client_encoding', 'UTF8', false)", "select current_setting('client_encoding')", "DO $$ BEGIN RAISE NOTICE '%', current_setting('client_encoding'); END $$", "insert into notes values ('set client_encoding = latin1')", "select set_config('search_path', 'app', false)"] {
            assert_eq!(run(PG, sql), None, "{sql}");
        }
    }

    #[test]
    fn masked_keeps_the_shape_and_drops_every_value() {
        for (e, sql, want) in [
            (PG, "select * from users where email = 'a@b.sa' and national_id = 1098765432 limit 10", "select * from users where email = ? and national_id = ? limit ?"),
            (PG, "select $1::int, E'it\\'s', $tag$secret$tag$, \"Weird Name\" from t -- token=abc\n", "select $1::int, ?, ?, \"Weird Name\" from t /* … */\n"),
            (PG, "/* api key sk-123 */ alter role app password 'hunter2'", "/* … */ alter role app password ?"),
            (MY, "SELECT `t`.`id` FROM t WHERE phone = \"0555\" AND x = :x # note\n", "SELECT `t`.`id` FROM t WHERE phone = ? AND x = :x /* … */\n"),
            (MY, "/*!40101 SET @pw = 'x' */ SELECT 0xDEAD, -1.5e3, ?", "/* … */ SELECT ?, -?, ?"),
            (PG, "select 'never closes and holds a secret", "select ?"),
            (PG, "select a1, t2.col from t2", "select a1, t2.col from t2"),
        ] {
            assert_eq!(masked(e, sql), want, "{sql}");
        }
    }

    #[test]
    fn limit_only_counts_at_the_top_level() {
        for (e, sql) in [
            (PG, "select * from t limit 5"),
            (MY, "SELECT * FROM t LIMIT 5, 10;"),
            (PG, "select * from t order by 1 fetch first 5 rows only"),
            (PG, "select * from t fetch next 5 rows only"),
            (PG, "(select 1) union all (select 2) limit 3"),
            (PG, "select 1 # 2 limit 5"), // # is an operator in PostgreSQL
            (PG, "select cast(x as int) from t limit 1"),
            (MY, "select 1 /* a /* b */ limit 5 */"), // MySQL comments do not nest
        ] {
            assert!(scan(e, sql).limit, "{sql}");
        }
        for (e, sql) in [
            (PG, "select * from (select * from t limit 5) x"),
            (PG, "with a as (select 1 limit 1) select * from a"),
            (PG, "select * from t where id in (select id from u limit 5)"),
            (PG, "select 'limit 5', \"limit\", $$ limit $$, $t$ limit $t$ from t -- limit 5\n/* limit */"),
            (PG, "select e'it\\'s limit' from t"),
            (PG, "select 1 /* a /* b */ limit 5 */"), // PostgreSQL comments nest
            (PG, "select 1 as limit"),
            (PG, "select t.limit from t"),
            (PG, "select * from t order by id offset 10"),
            (MY, "select 'a\\' limit 5' from t"),
            (MY, "select 1 # limit 5"),
            (MY, "select `limit` from t"),
            (PG, "select '日本' as x from t where y = $1"),
        ] {
            assert!(!scan(e, sql).limit, "{sql}");
        }
    }

    #[test]
    fn statement_shape() {
        let s = scan(PG, "  /* c */ (select 1) union (select 2)");
        assert_eq!(s.first, "SELECT");
        assert!(s.cursor_ok());
        assert!(scan(PG, "with x as (select 1) select * from x").cursor_ok());
        assert!(scan(PG, "values (1), (2)").cursor_ok());
        assert!(scan(PG, "table t").cursor_ok());
        for sql in ["explain select 1", "show server_version", "with x as (delete from t returning *) select * from x", "select * into u from t", "select * from t for update", "insert into t values (1)"] {
            assert!(!scan(PG, sql).cursor_ok(), "{sql}");
        }
        assert!(scan(PG, "select 'delete' as \"update\", deleted from t").cursor_ok());
    }

    #[test]
    fn statement_end_stops_before_the_trailing_semicolon() {
        for (sql, text) in [("select 1 ; -- done\n", "select 1 "), ("select 1;;", "select 1"), ("select 1 -- done", "select 1 -- done"), ("select ';'", "select ';'"), ("select (1;2)", "select (1;2)")] {
            assert_eq!(&sql[..scan(PG, sql).end], text, "{sql}");
        }
        let two = "select 1; select 2";
        assert_eq!(scan(PG, two).end, two.len());
    }

    #[test]
    fn mysql_write_targets() {
        let t = |s: Option<&str>, n: &str| Target::Table(TableName { schema: s.map(str::to_string), name: n.into() });
        for (sql, want) in [
            ("insert into t values (1)", vec![t(None, "t")]),
            ("INSERT LOW_PRIORITY IGNORE INTO `my db`.`odd``name` (a) SELECT a FROM src", vec![t(Some("my db"), "odd`name")]),
            ("replace t set a = 1", vec![t(None, "t")]),
            ("update /* x */ s.t as x set x.a = 1 where id = (select max(id) from other)", vec![t(Some("s"), "t")]),
            ("update a join b on a.id = b.id set b.n = a.n, a.m = 2 where a.id in (1, 2)", vec![t(None, "b"), t(None, "a")]),
            ("update a x, s.b y set y.n = x.n", vec![t(Some("s"), "b")]),
            ("update a, b set n = 1", vec![Target::Column { column: "n".into(), among: vec![TableName { schema: None, name: "a".into() }, TableName { schema: None, name: "b".into() }] }]),
            ("delete from t where id = 1", vec![t(None, "t")]),
            ("delete quick from s.t x where x.id = 1 order by id limit 3", vec![t(Some("s"), "t")]),
            ("delete x from a x join b y on x.id = y.id", vec![t(None, "a")]),
            ("delete a.*, b from a left join b using (id) where b.id is null", vec![t(None, "a"), t(None, "b")]),
            ("delete from y using a x, s.b y where x.id = y.id", vec![t(Some("s"), "b")]),
        ] {
            assert_eq!(my_targets(sql), Ok(want), "{sql}");
        }
        for sql in [
            "update (select * from t) x set x.a = 1",
            "update a join (b join c on b.id = c.id) on a.id = b.id set a.n = 1",
            "update a x join b y on x.id = y.id set z.n = 1",
            "update a x join b y on x.id = y.id set a.n = 1", // a has an alias: MySQL rejects `a.n`
            "delete z from a x join b y on x.id = y.id",
            "delete from a, b where a.id = 1",
            "with c as (select 1) update t join c set t.a = 1",
            "load data infile 'x' into table t",
        ] {
            assert!(my_targets(sql).is_err(), "{sql}");
        }
        let calls: Vec<String> = my_calls("select f(1), s.g(x), `h` (2), 'k(' from t").into_iter().map(|n| format!("{:?}.{}", n.schema, n.name)).collect();
        assert_eq!(calls, ["None.f", "Some(\"s\").g", "None.h"]);
    }

    #[test]
    fn fragments() {
        let at = |e, f: &str| check_fragment(e, f).unwrap_err().0;
        for (e, f) in [(PG, "status = 'paid' and (a > 1 or b is null)"), (PG, "note = 'a;b -- c /* d' and x = $$;$$"), (PG, "a # 1 = 2"), (MY, "name = 'a#b' and `x-y` > 1"), (PG, "a = e'\\';'")] {
            assert!(check_fragment(e, f).is_ok(), "{f}");
        }
        assert_eq!(at(PG, "1=1; drop table t"), 4);
        assert_eq!(at(PG, "1=1 --"), 5);
        assert_eq!(at(MY, "a = 1 # x"), 7);
        assert_eq!(at(PG, "a = 1 /* x */"), 7);
        assert_eq!(at(PG, "(a = 1"), 1);
        assert_eq!(at(PG, "a = 1)"), 6);
        assert_eq!(at(PG, "a = 'x"), 5);
        assert_eq!(at(PG, "a = \"x"), 5);
        assert_eq!(at(PG, "a = $t$x"), 5);
        assert_eq!(at(PG, "   "), 1);
        assert_eq!(at(PG, &"a".repeat(MAX_FRAGMENT + 1)), MAX_FRAGMENT + 1);
        assert_eq!(at(PG, "a = 'é'; x"), 8); // characters, not bytes
        assert!(check_fragment(PG, &"a".repeat(MAX_FRAGMENT)).is_ok());
    }

    #[test]
    fn mysql_session_changes() {
        for (sql, what) in [
            ("select @x := 5", "@x :="),
            ("SELECT id, @n:=@n+1 AS rn FROM t, (SELECT @n := 0) z", "@n :="),
            ("select (@`odd` := 1) + 1", "@`odd` :="),
            ("select @'q'   :=   2", "@'q' :="),
            ("SELECT 1 INTO @x", "INTO @x"),
            ("select id, name into @id, @name from t limit 1", "INTO @id"),
            ("select id from t limit 1 into\n  @id", "INTO @id"),
            ("do @x := 1", "@x :="),
            ("explain analyze select @x := 1", "@x :="),
            ("set @x = 1", "SET"),
            ("/* why */ SET SESSION sql_mode = ''", "SET"),
            ("set names latin1", "SET"),
            ("select 1 /*!50000 , @x := 5 */", "@x :="),
            ("/*!40101 SET @x = 1 */", "SET"),
            ("select 1 /*M!100100 into @x */", "INTO @x"),
            ("select 1, --(@x := 5)\n 2", "@x :="), // no space after --: not a comment in MySQL
        ] {
            assert_eq!(my_session_change(sql).as_deref(), Some(what), "{sql}");
        }
        for sql in [
            "select @x",
            "select @x = 1, @x <> 2 from t where c = @x",
            "select ':=' as s, 'into @x' as t, `a:=b` from t",
            "select \"@x := 1\"",
            "select 1 -- @x := 2\n",
            "select 1 # @x := 2",
            "select 1 /* into @x */",
            "select @@session.sql_mode, @@autocommit",
            "update t set a = 1 where b = @x",
            "select * from t into outfile '/tmp/x'",
            "select 5--1",
        ] {
            assert_eq!(my_session_change(sql), None, "{sql}");
        }
    }
}
