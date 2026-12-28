import { assertEquals, assertNotStrictEquals, assertStrictEquals, assertThrows } from "@std/assert";
import {
  buildEnv,
  CommandBuilder,
  createRedirectScanner,
  escapeArg,
  getAbortedSignal,
  getCommandBuilderState,
  KillController,
  type KillSignal,
  linkInterpolatedCommandSignals,
} from "./command.ts";
import { parseCommand } from "./shell.ts";

Deno.test("escapes arg", () => {
  assertEquals(escapeArg("hello"), "hello");
  assertEquals(escapeArg(""), "''");
  assertEquals(escapeArg("'abc'"), `''"'"'abc'"'"''`);
});

Deno.test("redirect scanner only scans the newly appended text", () => {
  const scanner = createRedirectScanner();
  assertEquals(scanner.scan("cat <"), "<");
  // changing what was already scanned has no effect, which is what keeps
  // building a command with many expressions linear (rescanning from the
  // start would return `>` here)
  assertEquals(scanner.scan("echo> "), "<");
});

Deno.test("redirect scanner only lets whitespace separate the operator from its target", () => {
  // non-ascii whitespace separates them, but any other non-ascii character
  // is an ordinary argument that leaves no redirect pending
  assertEquals(createRedirectScanner().scan("cat <\u00a0"), "<");
  assertEquals(createRedirectScanner().scan("cat < é"), undefined);
});

Deno.test("redirect scanner tracks quoting across scans", () => {
  const scanner = createRedirectScanner();
  assertEquals(scanner.scan("echo '"), undefined);
  assertEquals(scanner.scan("echo '> "), undefined); // still quoted
  assertEquals(scanner.scan("echo '> ' > "), ">");
});

Deno.test("redirect scanner tracks an escape across scans", () => {
  const scanner = createRedirectScanner();
  assertEquals(scanner.scan("echo \\"), undefined);
  // the backslash escapes the operator that only arrives in the next scan
  assertEquals(scanner.scan("echo \\< "), undefined);
});

Deno.test("redirect scanner resyncs when the redirect target is replaced", () => {
  const scanner = createRedirectScanner();
  assertEquals(scanner.scan("cat < "), "<");
  // what happens once the expression's stream is given an fd—the text is
  // shortened by the trailing whitespace before the fd is appended
  const text = "cat < ".trimEnd() + "&3";
  scanner.resyncAfterRedirect(text);
  assertEquals(scanner.scan(text + " "), undefined);
});

Deno.test("linkInterpolatedCommandSignals replays an already-aborted outer signal with its original signal", () => {
  // the outer command was aborted with SIGINT before the interpolated command
  // started, so the catch-up must replay SIGINT (exit code 130) rather than
  // defaulting to SIGTERM (143) and losing the specific abort exit code
  const outer = new KillController();
  outer.kill("SIGINT");
  const linked = linkInterpolatedCommandSignals(new CommandBuilder(), outer.signal);
  const signal = getCommandBuilderState(linked.builder).signals![0] as KillSignal;
  assertEquals(getAbortedSignal(signal), "SIGINT");
  assertEquals(signal.abortedExitCode, 130);
  linked.unsubscribe();
});

Deno.test("linkInterpolatedCommandSignals replays an already-aborted own signal with its original signal", () => {
  const own = new KillController();
  own.kill("SIGQUIT");
  const linked = linkInterpolatedCommandSignals(new CommandBuilder().signal(own.signal), undefined);
  const signal = getCommandBuilderState(linked.builder).signals![0] as KillSignal;
  assertEquals(getAbortedSignal(signal), "SIGQUIT");
  assertEquals(signal.abortedExitCode, 131);
  linked.unsubscribe();
});

Deno.test("linkInterpolatedCommandSignals lets the outer signal win when both are already aborted", () => {
  const outer = new KillController();
  outer.kill("SIGINT");
  const own = new KillController();
  own.kill("SIGQUIT");
  const linked = linkInterpolatedCommandSignals(new CommandBuilder().signal(own.signal), outer.signal);
  const signal = getCommandBuilderState(linked.builder).signals![0] as KillSignal;
  assertEquals(getAbortedSignal(signal), "SIGINT");
  linked.unsubscribe();
});

Deno.test("linkInterpolatedCommandSignals leaves a non-aborted signal alone", () => {
  const linked = linkInterpolatedCommandSignals(new CommandBuilder(), undefined);
  const signal = getCommandBuilderState(linked.builder).signals![0] as KillSignal;
  assertEquals(signal.aborted, false);
  assertEquals(getAbortedSignal(signal), undefined);
  linked.unsubscribe();
});

Deno.test("buildEnv handles case-insensitive overrides and unsets", () => {
  const env = buildEnv(
    { path: "/new", foo: undefined, bar: "1", BAR: "2" },
    false,
    true,
    { Path: "/old", FOO: "remove-me", Keep: "yes" },
  );
  assertEquals(env, { Keep: "yes", path: "/new", BAR: "2" });

  const caseSensitive = buildEnv(
    { path: "/new", foo: undefined },
    false,
    false,
    { Path: "/old", FOO: "keep-me" },
  );
  assertEquals(caseSensitive, { Path: "/old", FOO: "keep-me", path: "/new" });
});

Deno.test("redirect scanner ignores comments and resets redirect across newlines", () => {
  // apostrophe and redirect chars inside a comment must not poison later lines
  const s1 = createRedirectScanner();
  assertEquals(s1.scan("# don't redirect > here\ncat < "), "<");

  // comment after a semicolon or command starts at word boundary
  const s2 = createRedirectScanner();
  assertEquals(s2.scan("echo ok; # isn't a quote\necho hi > "), ">");

  // `#` mid-word is not a comment, so quotes/redirects after it still work normally
  const s3 = createRedirectScanner();
  assertEquals(s3.scan("echo foo#bar > "), ">");

  // redirect char inside a comment does not carry onto the next line
  const s4 = createRedirectScanner();
  assertEquals(s4.scan("# comment > \n"), undefined);
});

Deno.test("CommandBuilder copy-on-write isolates sibling builders and validates registerCommands upfront", async () => {
  const base = new CommandBuilder();
  // empty registerCommands returns the same builder
  assertStrictEquals(base.registerCommands({}), base);

  // invalid command name rejects without mutating base
  assertThrows(
    () =>
      base.registerCommands({
        good: () => ({ code: 0 }),
        "bad name": () => ({ code: 0 }),
      }),
    TypeError,
  );
  assertEquals("good" in getCommandBuilderState(base).commands, false);

  const withCmds = base.registerCommands({
    alpha: () => ({ code: 11 }),
    beta: () => ({ code: 22 }),
  });
  const withoutAlpha = withCmds.unregisterCommand("alpha");
  assertEquals("alpha" in getCommandBuilderState(base).commands, false);
  assertEquals("alpha" in getCommandBuilderState(withCmds).commands, true);
  assertEquals("beta" in getCommandBuilderState(withCmds).commands, true);
  assertEquals("alpha" in getCommandBuilderState(withoutAlpha).commands, false);
  assertEquals("beta" in getCommandBuilderState(withoutAlpha).commands, true);

  // env, shellOptions, stdout/stderr, quiet, captureCombined remain isolated across siblings
  const branchA = base.env("K", "a").pipefail(true).nullglob(true).quiet("stdout");
  const branchB = base.env("K", "b").failglob(true).captureCombined();
  assertEquals(getCommandBuilderState(base).env, {});
  assertEquals(getCommandBuilderState(branchA).env, { K: "a" });
  assertEquals(getCommandBuilderState(branchB).env, { K: "b" });
  assertEquals(getCommandBuilderState(base).shellOptions, {});
  assertEquals(getCommandBuilderState(branchA).shellOptions, { pipefail: true, nullglob: true, failglob: false });
  assertEquals(getCommandBuilderState(branchB).shellOptions, { failglob: true });
  assertEquals(getCommandBuilderState(base).stdout.kind, "inherit");
  assertEquals(getCommandBuilderState(branchA).stdout.kind, "piped");
  assertEquals(getCommandBuilderState(branchA).stderr.kind, "inherit");
  assertEquals(getCommandBuilderState(branchB).stdout.kind, "piped");
  assertEquals(getCommandBuilderState(branchB).stderr.kind, "piped");

  // printCommandLogger propagates downward without affecting parent
  const parentLogs: string[] = [];
  const childLogs: string[] = [];
  const parent = new CommandBuilder().printCommand().command("true").stdout("null");
  const childInherit = parent.env("X", "1");
  const childOverride = parent.env("X", "2");
  parent.setPrintCommandLogger((msg) => parentLogs.push(msg));
  childOverride.setPrintCommandLogger((msg) => childLogs.push(msg));
  await childInherit;
  await childOverride;
  assertEquals(parentLogs, ["true"]);
  assertEquals(childLogs, ["true"]);
});

Deno.test("parseCommand caches repeatable scripts and skips sentinels, uncacheable, oversized, and errors", () => {
  const script = "echo cache-test-unique-1 && echo cache-test-unique-2";
  const first = parseCommand(script);
  const second = parseCommand(script);
  assertStrictEquals(first, second);

  // explicit cacheable=false returns a fresh AST
  const uncached = parseCommand(script, false);
  assertNotStrictEquals(uncached, first);
  assertEquals(uncached, first);

  // scripts containing NUL (command-ref sentinels) bypass cache
  const withNull = "echo \0sentinel\0";
  const n1 = parseCommand(withNull);
  const n2 = parseCommand(withNull);
  assertNotStrictEquals(n1, n2);
  assertEquals(n1, n2);

  // scripts exceeding 4096 chars bypass cache
  const longScript = `echo ${"a".repeat(4100)}`;
  const l1 = parseCommand(longScript);
  const l2 = parseCommand(longScript);
  assertNotStrictEquals(l1, l2);
  assertEquals(l1, l2);

  // syntax errors throw every time and are not cached
  assertThrows(() => parseCommand("echo 'unterminated"));
  assertThrows(() => parseCommand("echo 'unterminated"));
});
