// Checks how the SQL editor cuts a script into statements to run (src/sql/scope.ts `script`): the text sent is exactly the
// statement's, semicolons inside strings, names, comments and bodies never cut, and unsafe boundaries are refused, not guessed.
// Run: bun dev/statements-check.ts
import assert from "node:assert/strict";
import { leadingWord, pieceLabel, plainRead, script, unbounded } from "../src/sql/scope";

const sqls = (text: string, engine: "postgres" | "mysql" = "postgres") => script(text, engine).map((p) => p.sql);
const problems = (text: string, engine: "postgres" | "mysql" = "postgres") => script(text, engine).map((p) => !!p.problem);

// Plain statements, trailing and empty semicolons, comments between them; exact text, leading comments kept.
assert.deepEqual(sqls("select 1;\nselect 2"), ["select 1", "select 2"]);
assert.deepEqual(sqls("select 1;;  ;\n\n-- just a note\n;select 2;"), ["select 1", "select 2"]);
assert.deepEqual(sqls("-- first\nselect 1 ; /* between */ select  2\n;"), ["-- first\nselect 1", "/* between */ select  2"]);
for (const p of script("select 1;\n  select 'x' ; ", "postgres")) assert.equal("select 1;\n  select 'x' ; ".slice(p.from, p.to), p.sql);

// Semicolons that are not boundaries.
assert.deepEqual(sqls("select 'a;b', \"c;d\" from t; select 2"), ["select 'a;b', \"c;d\" from t", "select 2"]);
assert.deepEqual(sqls("select 'it''s; fine'; select E'x\\';y'; select 3"), ["select 'it''s; fine'", "select E'x\\';y'", "select 3"]);
assert.deepEqual(sqls("select 1 -- a; b\n; select 2"), ["select 1 -- a; b", "select 2"]);
assert.deepEqual(sqls("select /* a; /* nested; */ still; */ 1; select 2"), ["select /* a; /* nested; */ still; */ 1", "select 2"], "PostgreSQL comments nest");
assert.deepEqual(
  sqls("create function f() returns int as $body$ begin return 1; end; $body$ language plpgsql; select $$a;b$$; select 3"),
  ["create function f() returns int as $body$ begin return 1; end; $body$ language plpgsql", "select $$a;b$$", "select 3"],
);
assert.deepEqual(sqls("with a as (select 1 as x), b as (select x from a) select * from (select x from b) s; select 2"), ["with a as (select 1 as x), b as (select x from a) select * from (select x from b) s", "select 2"]);
assert.deepEqual(sqls("select $1::int; select 2"), ["select $1::int", "select 2"]);

// MySQL.
assert.deepEqual(sqls("select 'a\\';b'; select `x;y` from t; select \"q;\"", "mysql"), ["select 'a\\';b'", "select `x;y` from t", "select \"q;\""]);
assert.deepEqual(sqls("select 1 # note; here\n; select 2", "mysql"), ["select 1 # note; here", "select 2"]);
assert.deepEqual(sqls("select 5--1; select 2", "mysql"), ["select 5--1", "select 2"], "`--` without a space is minus minus");
assert.deepEqual(sqls("select 5-- 1;\nselect 2", "mysql"), ["select 5-- 1;\nselect 2"], "`-- ` is a comment to the end of the line");
assert.deepEqual(sqls("/*!40101 SET @x = 1 */; select /*+ MAX_EXECUTION_TIME(1000) */ 1", "mysql"), ["/*!40101 SET @x = 1 */", "select /*+ MAX_EXECUTION_TIME(1000) */ 1"], "executable comments are statements");
assert.deepEqual(sqls("/* only a comment */; select 1", "mysql"), ["select 1"]);
assert.deepEqual(sqls("/* a /* b */ select 1; select 2", "mysql"), ["/* a /* b */ select 1", "select 2"], "MySQL comments do not nest");

// Refused, never guessed.
assert.deepEqual(problems("select 1; select 'open; select 2"), [false, true], "an unterminated string makes only the last statement unsafe");
assert.match(script("select 1; select $$x; y", "postgres")[1].problem!, /never closed/);
assert.deepEqual(problems("select 1; /* open; select 2"), [false], "an open comment is not a statement");
assert.deepEqual(problems("create procedure p() begin select 1; select 2;", "mysql"), [true], "a routine body that never ends");
assert.deepEqual(problems("begin; select 1; commit", "mysql"), [false, false, false], "BEGIN alone is a transaction, not a body");

// MySQL DELIMITER, as the mysql client reads it: a command of its own (never sent), then the new delimiter cuts.
const pieces = (text: string, engine: "postgres" | "mysql" = "mysql", delim?: string) => script(text, engine, delim).map((p) => (p.directive ? `[${p.directive}]` : p.sql));
assert.deepEqual(pieces("select 1;\nDELIMITER //\ncreate procedure p() begin select 1; end //\nDELIMITER ;\nselect 2"), ["select 1", "[//]", "create procedure p() begin select 1; end", "[;]", "select 2"]);
assert.deepEqual(pieces("delimiter $$\nselect 'a$$b'; select 2 $$ select 3$$"), ["[$$]", "select 'a$$b'; select 2", "select 3"], "the delimiter inside a string is text");
assert.deepEqual(pieces("DELIMITER ;;\n/*!50003 CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET NEW.a = 1 */;;\nDELIMITER ;"), ["[;;]", "/*!50003 CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET NEW.a = 1 */", "[;]"], "mysqldump's triggers");
assert.deepEqual(pieces("begin select 1; end //\nselect 2", "mysql", "//"), ["begin select 1; end", "select 2"], "a selection read in the delimiter before it");
// Routine bodies written without DELIMITER: their semicolons belong to the body.
assert.deepEqual(pieces("select 1; create procedure p() begin select 1; select 2; end; select 3"), ["select 1", "create procedure p() begin select 1; select 2; end", "select 3"]);
assert.deepEqual(
  pieces("CREATE PROCEDURE p(n INT)\nBEGIN\n  DECLARE i INT DEFAULT 0;\n  lbl: LOOP\n    SET i = i + 1;\n    IF i > n THEN LEAVE lbl; END IF;\n  END LOOP;\n  WHILE i > 0 DO SET i = i - 1; END WHILE;\n  REPEAT SET i = i + 1; UNTIL i > 3 END REPEAT;\n  SELECT CASE WHEN i > 1 THEN 'a' ELSE 'b' END, IF(i > 1, 1, 0), REPEAT('x', 2);\n  CASE i WHEN 1 THEN SELECT 1; ELSE SELECT 2; END CASE;\nEND;\nSELECT 9"),
  ["CREATE PROCEDURE p(n INT)\nBEGIN\n  DECLARE i INT DEFAULT 0;\n  lbl: LOOP\n    SET i = i + 1;\n    IF i > n THEN LEAVE lbl; END IF;\n  END LOOP;\n  WHILE i > 0 DO SET i = i - 1; END WHILE;\n  REPEAT SET i = i + 1; UNTIL i > 3 END REPEAT;\n  SELECT CASE WHEN i > 1 THEN 'a' ELSE 'b' END, IF(i > 1, 1, 0), REPEAT('x', 2);\n  CASE i WHEN 1 THEN SELECT 1; ELSE SELECT 2; END CASE;\nEND", "SELECT 9"],
);
assert.deepEqual(pieces("CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW IF NEW.a < 0 THEN SET NEW.a = 0; END IF; select 2"), ["CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW IF NEW.a < 0 THEN SET NEW.a = 0; END IF", "select 2"]);
assert.deepEqual(pieces("CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN 1; select 2"), ["CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN 1", "select 2"], "a routine without a body");
assert.deepEqual(pieces("drop table if exists t; create table if not exists t (a int); select 2"), ["drop table if exists t", "create table if not exists t (a int)", "select 2"]);
assert.deepEqual(pieces("create function f() returns int language sql begin atomic select 1; select case when true then 1 end; end; select 2", "postgres"), ["create function f() returns int language sql begin atomic select 1; select case when true then 1 end; end", "select 2"]);
assert.deepEqual(problems("select 1; create function f() returns int as $$ select 1 $$ language sql; select 2"), [false, false, false]);

// Labels.
assert.equal(pieceLabel("select * from public.users u join orders o on o.user_id = u.id", "postgres"), "users");
assert.equal(pieceLabel('select count(*) from "Order Items"', "postgres"), "Order Items");
assert.equal(pieceLabel("-- totals\nselect 1", "postgres"), "SELECT");
assert.equal(pieceLabel("show tables", "mysql"), "SHOW");
assert.equal(pieceLabel("update `shop`.`orders` set x = 1", "mysql"), "orders");

// Which statements go straight to the read-only run without the backend's write check (src/sql/scope.ts `plainRead`).
// A "read" here skips the check, so anything that could change data or need a writable transaction must not pass.
for (const [sql, engine] of [["select * from t where note = 'update'", "postgres"], ["-- delete me\nSELECT 1", "postgres"], ["show tables", "mysql"], ["explain select * from t", "postgres"], ["(select 1)", "postgres"], ["select updated_at from t", "postgres"]] as const)
  assert.equal(plainRead(sql, engine), true, sql);
for (const [sql, engine] of [
  ["update t set a = 1", "postgres"],
  ["with x as (delete from t returning *) select * from x", "postgres"],
  ["select * from t for update", "postgres"],
  ["select * into t2 from t", "postgres"],
  ["explain analyze delete from t", "postgres"],
  ["select 1 into @x", "mysql"],
  ["begin", "postgres"],
  ["start transaction", "mysql"],
  ["call p()", "mysql"],
  ["set autocommit = 1", "mysql"],
  ["create table x (a int)", "postgres"],
  ["", "postgres"],
  ["use shop", "mysql"],
] as const)
  assert.equal(plainRead(sql, engine), false, sql);

// The word Analyze judges a statement by (src/sql/scope.ts `leadingWord`): past comments and opening parentheses, with
// each engine's comment rules (PostgreSQL nests block comments; only MySQL has `#`).
for (const [sql, engine, want] of [
  ["select 1", "mysql", "select"],
  ["  -- why\n/* note */ ((WITH x as (select 1) select * from x))", "postgres", "with"],
  ["/* a /* nested */ still */ values (1)", "postgres", "values"],
  ["/* a /* nested */ select 1", "mysql", "select"],
  ["/* a /* nested */ select 1", "postgres", null],
  ["#c\nTABLE t", "mysql", "table"],
  ["#c\nselect 1", "postgres", null],
  ["; select 1", "mysql", null],
  ["/* never closed select 1", "mysql", null],
  ["", "mysql", null],
] as const)
  assert.equal(leadingWord(sql, engine), want, sql);
// One pass whatever the text: the shapes that made the earlier pattern backtrack stay instant.
for (const sql of ["/*".repeat(50_000), "-- x\n".repeat(50_000) + "(", " /**/".repeat(50_000) + "delete", "\t".repeat(100_000) + "/*"]) {
  const t = performance.now();
  leadingWord(sql, "mysql");
  assert.ok(performance.now() - t < 250, `leadingWord took ${Math.round(performance.now() - t)} ms on ${sql.length} chars`);
}

// Which changes are announced as touching every row of their table (src/sql/scope.ts `unbounded`): a join, USING or
// LIMIT limits the rows as much as a WHERE does.
for (const [sql, want] of [
  ["update t set a = 1", true],
  ["delete from t", true],
  ["update t set a = 1, b = 2", true],
  ["update t set a = (select 1 where true)", true],
  ["update t set a = 1 where id = 1", false],
  ["UPDATE shop.orders o JOIN audit a ON a.order_id = o.id SET o.status = 'audited'", false],
  ["update a, b set a.x = b.x", false],
  ["delete a from a join b on a.id = b.id", false],
  ["delete from a using b where a.id = b.id", false],
  ["delete from t limit 10", false],
] as const)
  assert.equal(unbounded(sql, "mysql"), want, sql);

// The saved scripts running as written is tested with (src-tauri/src/script.rs live tests): the editor cuts them into the same
// statements as script.rs `numbered`, none refused, each exactly its text in the file. The EF Core idempotent scripts
// (Pomelo) send every statement but their DELIMITER lines, each CREATE PROCEDURE … END as one.
for (const [file, n, sent, bodies] of [
  ["bookshop-loyalty-migration.sql", 45, 45, 0],
  ["bookshop-lookup-indexes.sql", 18, 18, 0],
  ["bookshop-ef-idempotent-range.sql", 180, 120, 30],
  ["bookshop-ef-idempotent-all.sql", 919, 613, 153],
] as const) {
  const text = await Bun.file(new URL(`../src-tauri/fixtures/scripts/${file}`, import.meta.url)).text();
  const ps = script(text, "mysql");
  const out = ps.filter((p) => !p.directive);
  assert.deepEqual([ps.length, out.length, out.filter((p) => /^CREATE PROCEDURE[^]*\bEND$/.test(p.sql)).length], [n, sent, bodies], file);
  assert.ok(ps.every((p) => !p.problem && text.slice(p.from, p.to) === p.sql), file);
  assert.ok(ps.filter((p) => p.directive).every((p) => /^DELIMITER (\/\/|;)$/.test(p.sql)), file);
}

console.log("statements: ok");
