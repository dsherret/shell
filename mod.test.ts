import { assert, assertEquals, assertMatch, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { Buffer } from "@std/io/buffer";
import { readAll } from "@std/io/read-all";
import { toWritableStream } from "@std/io/to-writable-stream";
import { readerFromStreamReader } from "@std/io/reader-from-stream-reader";
import * as path from "node:path";
import * as fs from "node:fs";
import { which } from "which";
import {
  CommandBuilder,
  type CommandContext,
  type CommandHandler,
  create,
  createExecutableCommand,
  KillController,
  KillSignal,
  ProcessTracker,
  type ProcessTrackerEvent,
  ShellError,
  type Signal,
  stdin,
  type TrackedProcess,
  whichRealEnv,
} from "./mod.ts";
import {
  $,
  buildCommandText,
  ensurePromiseNotResolved,
  getStdErr,
  mk$,
  sleep,
  usingTempDir,
  withTempDir,
} from "./src/test/helpers.ts";

Deno.test("should get stdout when piped", async () => {
  const output = await $`echo 5`.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "5\n");
});

Deno.test("should escape arguments", async () => {
  const text = await $`echo ${"testing 'this $TEST \`out"}`.text();
  assertEquals(text, "testing 'this $TEST `out");
});

Deno.test("should not get stdout when inherited (default)", async () => {
  const output = await $`echo "should output"`;
  assertEquals(output.code, 0);
  assertThrows(() => output.stdout, Error, `Stdout was not piped (was inherit).`);
});

Deno.test("should not get stdout when null", async () => {
  const output = await $`echo 5`.stdout("null");
  assertEquals(output.code, 0);
  assertThrows(() => output.stdout, Error, `Stdout was not piped (was null).`);
});

Deno.test("should capture stdout when piped", async () => {
  const output = await $`deno eval 'console.log(5);'`.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "5\n");
});

Deno.test("should capture stdout when inherited and piped", async () => {
  const output = await $`deno eval 'console.log(5);'`.stdout("inheritPiped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "5\n");
});

Deno.test("allows leading and trailing whitespace", async () => {
  const output = await $`
  echo 5
`.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "5\n");
});

Deno.test("multi-line: lines run in order", async () => {
  const output = await $`
    echo one
    echo two
    echo three
  `.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "one\ntwo\nthree\n");
});

Deno.test("multi-line: stops at the first failing line and surfaces its exit code", async () => {
  const output = await $`
    echo before
    exit 3
    echo after
  `.stdout("piped").noThrow();
  assertEquals(output.code, 3);
  assertEquals(output.stdout, "before\n");
});

Deno.test("multi-line: blank lines between commands are skipped", async () => {
  const output = await $`
    echo one


    echo two
  `.stdout("piped");
  assertEquals(output.stdout, "one\ntwo\n");
});

Deno.test("multi-line: tab-indented lines still run", async () => {
  const output = await $`
\techo one
\techo two
`.stdout("piped");
  assertEquals(output.stdout, "one\ntwo\n");
});

Deno.test("multi-line: CRLF line endings are supported", async () => {
  const output = await $`echo one\r\necho two`.stdout("piped");
  assertEquals(output.stdout, "one\ntwo\n");
});

Deno.test("multi-line: an env var set earlier is visible to a later line", async () => {
  const output = await $`
    export FOO=bar
    echo "$FOO"
  `.stdout("piped");
  assertEquals(output.stdout, "bar\n");
});

Deno.test("multi-line: a shell var assignment is visible to a later line", async () => {
  const output = await $`
    FOO=bar
    echo "$FOO"
  `.stdout("piped");
  assertEquals(output.stdout, "bar\n");
});

Deno.test("multi-line: a trailing `&&` continues onto the next line", async () => {
  const output = await $`
    echo one &&
      echo two
  `.stdout("piped");
  assertEquals(output.stdout, "one\ntwo\n");
});

Deno.test("multi-line: a trailing `||` continues onto the next line", async () => {
  // use a subshell so the failing command doesn't exit the whole script
  const output = await $`
    (exit 3) ||
      echo recovered
  `.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "recovered\n");
});

Deno.test("multi-line: a trailing pipe continues onto the next line", async () => {
  const output = await $`
    echo hello |
      deno eval "for await (const _ of Deno.stdin.readable) {} console.log('piped')"
  `.stdout("piped");
  assertEquals(output.stdout, "piped\n");
});

Deno.test("multi-line: a newline inside double quotes is preserved", async () => {
  const output = await $`echo "hello
world"`.stdout("piped");
  assertEquals(output.stdout, "hello\nworld\n");
});

Deno.test("multi-line: a newline inside single quotes is preserved", async () => {
  const output = await $`echo 'hello
world'`.stdout("piped");
  assertEquals(output.stdout, "hello\nworld\n");
});

Deno.test("multi-line: errexit is on by default so a failing line aborts the rest", async () => {
  const output = await $`
    echo first
    (exit 3)
    echo unreachable
  `.stdout("piped").noThrow();
  assertEquals(output.code, 3);
  assertEquals(output.stdout, "first\n");
});

Deno.test("single-line: `a; b` does NOT fail-fast — b runs even if a fails", async () => {
  const output = await $`(exit 3); echo still-ran`.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "still-ran\n");
});

Deno.test("multi-line: `set +e` in the script re-enables continue-on-failure", async () => {
  const output = await $`
    set +e
    (exit 3)
    echo still-ran
  `.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "still-ran\n");
});

Deno.test("single-line: `set -e` in the script opts into fail-fast", async () => {
  const output = await $`set -e; (exit 3); echo unreachable`.stdout("piped").noThrow();
  assertEquals(output.code, 3);
  assertEquals(output.stdout, "");
});

Deno.test("errexit: failure inside `||` is tested, not aborted", async () => {
  const output = await $`
    (exit 3) || echo recovered
    echo after
  `.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "recovered\nafter\n");
});

Deno.test("line continuation: backslash-newline between tokens is elided", async () => {
  const output = await $`echo hello \
world`.stdout("piped");
  assertEquals(output.stdout, "hello world\n");
});

Deno.test("line continuation: backslash-newline inside a word joins the halves", async () => {
  const output = await $`echo hel\
lo`.stdout("piped");
  assertEquals(output.stdout, "hello\n");
});

Deno.test("line continuation: backslash-newline inside double quotes joins the halves", async () => {
  const output = await $`echo "hel\
lo"`.stdout("piped");
  assertEquals(output.stdout, "hello\n");
});

// mirrors the `command_substitution` test in deno_task_shell
Deno.test("command substitution", async () => {
  assertEquals((await $`echo $(echo 1)`.stdout("piped")).stdout, "1\n");
  assertEquals((await $`echo $(echo 1 && echo 2)`.stdout("piped")).stdout, "1 2\n");
  assertEquals((await $`echo "hi $(echo 1)"`.stdout("piped")).stdout, "hi 1\n");
  // nested
  assertEquals((await $`echo $(echo $(echo 1))`.stdout("piped")).stdout, "1\n");
  // deno_task_shell additionally tests `&` async commands inside the
  // substitution (e.g. `$(sleep 0.1 && echo 1 & echo echo) 2`). This fork
  // intentionally does not support backgrounding, so those forms reject.
  await assertRejects(() => $`$(echo 1 & echo echo) 2`.text(), Error, "Async commands are not supported");
});

// mirrors the `backticks` test in deno_task_shell
Deno.test("backticks", async () => {
  assertEquals((await $`echo \`\``.stdout("piped")).stdout, "\n");
  assertEquals((await $`echo \`echo 1\``.stdout("piped")).stdout, "1\n");
  assertEquals((await $`echo \`echo 1 && echo 2\``.stdout("piped")).stdout, "1 2\n");
  assertEquals((await $`echo "hi \`echo 1\`"`.stdout("piped")).stdout, "hi 1\n");
  // nested
  assertEquals((await $`echo \`echo \\\`echo 1\\\`\``.stdout("piped")).stdout, "1\n");
  // see note in "command substitution" about async being unsupported in this fork
  await assertRejects(() => $`\`echo 1 & echo echo\` 2`.text(), Error, "Async commands are not supported");
});

// mirrors the `reserved_words_in_argument_position` test in deno_task_shell
Deno.test("reserved words in argument position", async () => {
  // a reserved word is only special as the command name, so as an argument it's a plain word
  const words = "if then elif else fi do done case esac while until for in";
  assertEquals(await $`echo ${words}`.text(), words);
  assertEquals(await $`deno eval 'console.log(Deno.args.join(","))' -- for while`.text(), "for,while");
  assertEquals(await $`FOO=if && echo $FOO`.text(), "if");
  // reserved words are only recognized as a whole unquoted word and are case sensitive
  assertEquals(await $`echo iffy --if if.txt "if" IF`.text(), "iffy --if if.txt if IF");

  // ...but as the command name they're still rejected, since compound commands aren't supported
  await assertReservedWordError(() => $`if foo`);
  await assertReservedWordError(() => $`echo 1; done`);
  await assertReservedWordError(() => $`(esac)`);
  await assertReservedWordError(
    () =>
      $`
        echo 1
        for
      `,
    " (line 2)",
  );
  // quoting suppresses the reserved word, leaving a command name that doesn't exist
  assertEquals((await $`"if" foo`.noThrow().stderr("piped")).code, 127);

  // the parser rejects with a string rather than an Error, so assertRejects can't be used here
  async function assertReservedWordError(action: () => PromiseLike<unknown>, suffix = "") {
    const error = await action().then(() => undefined, (error) => error);
    assertStringIncludes(String(error), `Unsupported reserved word.${suffix}\n`);
  }
});

// mirrors the `brace_expansion` test in deno_task_shell
Deno.test("brace expansion", async () => {
  // comma form
  assertEquals(await $`echo {a,b,c}`.text(), "a b c");
  // prefix and suffix concat
  assertEquals(await $`echo pre{a,b}post`.text(), "preapost prebpost");
  // cartesian product across multiple braces
  assertEquals(await $`echo {a,b}{1,2}`.text(), "a1 a2 b1 b2");
  // nested
  assertEquals(await $`echo {a,{b,c}}`.text(), "a b c");
  // integer range, reverse range, and range with step
  assertEquals(await $`echo {1..3}`.text(), "1 2 3");
  assertEquals(await $`echo {3..1}`.text(), "3 2 1");
  assertEquals(await $`echo {1..7..2}`.text(), "1 3 5 7");
  // single-char range
  assertEquals(await $`echo {a..e}`.text(), "a b c d e");
  // empty alternatives expand to empty strings
  assertEquals(await $`echo x{a,,b}y`.text(), "xay xy xby");

  // bare {} is literal (find -exec {} idiom), as is a single-element or unmatched brace
  assertEquals(await $`echo {}`.text(), "{}");
  assertEquals(await $`echo {abc}`.text(), "{abc}");
  assertEquals(await $`echo {abc`.text(), "{abc");
  assertEquals(await $`echo abc}`.text(), "abc}");
  // inside quotes braces are literal
  assertEquals(await $`echo "{a,b}"`.text(), "{a,b}");
  assertEquals(await $`echo '{a,b}'`.text(), "{a,b}");
});

// additional dax-specific coverage beyond deno_task_shell's two test functions
Deno.test("command substitution: output whitespace is collapsed and the word is concatenated", async () => {
  // matches deno_task_shell's `echo test$(echo "1    2")` => `test1 2`
  assertEquals((await $`echo test$(echo "1    2")`.stdout("piped")).stdout, "test1 2\n");
});

Deno.test("command substitution: can be assigned to a shell var", async () => {
  assertEquals(await $`A=$(echo hello) && echo $A`.text(), "hello");
});

Deno.test("command substitution: the whole command can come from a substitution", async () => {
  // mirrors deno_task_shell's `$(cat file)` case
  await withTempDir(async (dir) => {
    dir.join("file").writeTextSync("echo hello");
    assertEquals((await $`$(cat file)`.cwd(dir.toString()).stdout("piped")).stdout, "hello\n");
  });
});

Deno.test("command substitution: env changes inside it do not leak to the parent", async () => {
  // the inner export runs in a subshell, so the parent's FOO is unaffected
  const result = await $`export FOO=outer && echo $(export FOO=inner && echo $FOO):$FOO`.text();
  assertEquals(result, "inner:outer");
});

Deno.test("command substitution: expanding to nothing as the whole command is a no-op", async () => {
  // like other shells, a command word that expands to nothing does nothing and succeeds
  await assertNoOp($`$(true)`);
  // whitespace-only output collapses to empty, so these are no-ops too
  await assertNoOp($`$(echo)`);
  await assertNoOp($`$(echo "   ")`);

  // ...but a word after it becomes the command name
  const withArg = await $`$(true) nonexistentcommanddaxtest`.noThrow().stdout("piped").stderr("piped");
  assertEquals(withArg.code, 127);
  assertEquals(withArg.stdout, "");
  assertEquals(withArg.stderr, "dax: nonexistentcommanddaxtest: command not found\n");

  async function assertNoOp(command: CommandBuilder) {
    const result = await command.noThrow().stdout("piped").stderr("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "");
    assertEquals(result.stderr, "");
  }
});

Deno.test("command substitution: a no-op command's exit status within a list", async () => {
  // the no-op reports success, resetting an earlier failure like bash does
  const afterSemicolon = await $`false; $(true)`.noThrow().stdout("piped").stderr("piped");
  assertEquals(afterSemicolon.code, 0);
  assertEquals(afterSemicolon.stdout, "");
  assertEquals(afterSemicolon.stderr, "");
  const afterOr = await $`false || $(true)`.noThrow().stdout("piped").stderr("piped");
  assertEquals(afterOr.code, 0);
  assertEquals(afterOr.stdout, "");
  assertEquals(afterOr.stderr, "");

  // the two cases below never reach the no-op at all, so they pin nothing about it
  // today and only guard against a future change routing them through it

  // `&&` short circuits, so the failure stands
  assertEquals((await $`false && $(true)`.noThrow().stderr("piped")).code, 1);
  // `exit` ends the list first
  assertEquals((await $`exit 5; $(true)`.noThrow().stderr("piped")).code, 5);
});

Deno.test("command substitution: an env var prefix on a no-op command persists to the current shell", async () => {
  // POSIX-correct: when the command word expands to nothing, the variable
  // assignments affect the current execution environment exactly as a bare
  // `FOO=1` would, so bash prints `[1]` here and dax now matches.
  const result = await $`FOO=1 $(true) && echo "[$FOO]"`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 0);
  assertEquals(result.stdout, "[1]\n");
  assertEquals(result.stderr, "");
});

Deno.test("command substitution: chained env var prefixes on a no-op command reference each other and persist", async () => {
  // `BAR=$FOO` must see the earlier `FOO=1`, and both persist to the current
  // shell (bash prints `[1][1]`).
  const result = await $`FOO=1 BAR=$FOO $(true); echo "[$FOO][$BAR]"`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 0);
  assertEquals(result.stdout, "[1][1]\n");
  assertEquals(result.stderr, "");
});

Deno.test("command substitution: a no-op env var prefix becomes a shell var, not an exported env var", async () => {
  // like a bare assignment in bash, the value is a shell variable that is not
  // exported, so `printenv` (which only sees env vars) does not find it and prints
  // a blank line, yet the variable is still readable via expansion in the current shell.
  const result = await $`FOO=1 $(true); printenv FOO; echo "[$FOO]"`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 0);
  assertEquals(result.stdout, "\n[1]\n");
});

Deno.test("command substitution: an env var prefix on a real command does not persist to the parent", async () => {
  // scope boundary: a prefix assignment on a command with a real command word is
  // exported only to that command's environment, not the parent shell (bash prints
  // `1` then `[]`).
  const result = await $`FOO=1 printenv FOO; echo "[$FOO]"`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 0);
  assertEquals(result.stdout, "1\n[]\n");
  assertEquals(result.stderr, "");
});

Deno.test("should not get stdout when set to writer", async () => {
  const buffer = new Buffer();
  const output = await $`echo 5`.stdout(buffer);
  assertEquals(output.code, 0);
  assertEquals(new TextDecoder().decode(buffer.bytes()), "5\n");
  assertThrows(() => output.stdout, Error, `Stdout was streamed to another source and is no longer available.`);
});

Deno.test("should not get stderr when inherited only (default)", async () => {
  const output = await $`deno eval 'console.error("should output");'`;
  assertEquals(output.code, 0);
  assertThrows(
    () => output.stderr,
    Error,
    `Stderr was not piped (was inherit). Call .stderr("piped") or .stderr("inheritPiped") when building the command.`,
  );
});

Deno.test("should not get stderr when null", async () => {
  const output = await $`deno eval 'console.error(5);'`.stderr("null");
  assertEquals(output.code, 0);
  assertThrows(
    () => output.stderr,
    Error,
    `Stderr was not piped (was null). Call .stderr("piped") or .stderr("inheritPiped") when building the command.`,
  );
});

Deno.test("should capture stderr when piped", async () => {
  const output = await $`deno eval 'console.error(5);'`
    .env("NO_COLOR", "1") // deno uses colors when only stderr is piped
    .stderr("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stderr, "5\n");
});

Deno.test("should capture stderr when inherited and piped", async () => {
  const output = await $`deno eval -q 'console.error(5);'`
    .env("NO_COLOR", "1")
    .stderr("inheritPiped");
  assertEquals(output.code, 0);
  assertEquals(output.stderr, "5\n");
});

Deno.test("should not get stderr when set to writer", async () => {
  const buffer = new Buffer();
  const output = await $`deno eval 'console.error(5); console.log(1);'`
    .env("NO_COLOR", "1")
    .stderr(buffer);
  assertEquals(output.code, 0);
  assertEquals(new TextDecoder().decode(buffer.bytes()), "5\n");
  assertThrows(
    () => output.stderr,
    Error,
    `Stderr was streamed to another source and is no longer available.`,
  );
});

Deno.test("should get combined stdout and stderr when specified", async () => {
  const output = await $`echo 1 ; sleep 0.5 ; deno eval -q 'console.error(2);'`.captureCombined();
  assertEquals(output.code, 0);
  assertEquals(output.combined, "1\n2\n");
});

Deno.test("should not get combined stdout and stderr when not calling combined output", async () => {
  const output = await $`deno eval -q 'console.error("should output");'`.stdout("piped").stderr("piped");
  assertEquals(output.code, 0);
  assertThrows(
    () => output.combined,
    Error,
    `Stdout and stderr were not combined. Call .captureCombined() when building the command.`,
  );
});

Deno.test("should error setting stdout after getting combined output", () => {
  for (const value of ["null", "inherit"] as const) {
    assertThrows(
      () => {
        $``.captureCombined(true).stdout(value);
      },
      Error,
      "Cannot set stdout's kind to anything but 'piped' or 'inheritPiped' when combined is true.",
    );
    assertThrows(
      () => {
        $``.captureCombined(true).stderr(value);
      },
      Error,
      "Cannot set stderr's kind to anything but 'piped' or 'inheritPiped' when combined is true.",
    );
  }
});

Deno.test("should get output as bytes", async () => {
  {
    const output = await $`echo 5 && deno eval 'console.error(1);'`.bytes();
    assertEquals(new TextDecoder().decode(output), "5\n");
  }
  {
    const output = await $`echo 5 && deno eval 'console.error(1);'`.bytes("combined");
    assertEquals(new TextDecoder().decode(output), "5\n1\n");
  }
  {
    const output = await $`echo 5 && deno eval 'console.error(1);'`.env("NOCOLOR", "1")
      .bytes("stderr");
    assertEquals(new TextDecoder().decode(output), "1\n");
  }
});

Deno.test("should throw when exit code is non-zero", async () => {
  await assertRejects(
    async () => {
      await $`deno eval 'Deno.exit(1);'`;
    },
    Error,
    "Exited with code: 1",
  );

  await assertRejects(
    async () => {
      await $`deno eval 'Deno.exit(2);'`;
    },
    Error,
    "Exited with code: 2",
  );

  await assertRejects(
    async () => {
      await $`exit 3 && echo 1 && echo 2`;
    },
    Error,
    "Exited with code: 3",
  );

  // regression test for previous bug
  await assertRejects(
    async () => {
      await $`echo 1 && echo 2 && exit 3`;
    },
    Error,
    "Exited with code: 3",
  );
});

Deno.test("should include caller frame in error stack for failed commands", async () => {
  // guards against the V8 async-stack-trace limitation where the awaiter's
  // frame is dropped when a Promise is rejected from within an async
  // executor. the library captures the caller's stack at .then/.spawn and
  // appends it to the thrown error.
  //
  // relies on V8 propagating async stack frames through thenable `.then`
  // calls — fixed in https://chromium-review.googlesource.com/c/v8/v8/+/6826001
  // (merged 2025-08-07). skip on engines whose V8 predates that fix.
  async function probeAsyncFrames(): Promise<boolean> {
    let captured = "";
    await {
      then(resolve: () => void) {
        const holder: { stack?: string } = {};
        // deno-lint-ignore no-explicit-any
        (Error as any).captureStackTrace?.(holder);
        captured = holder.stack ?? "";
        resolve();
      },
    };
    return captured.includes("probeAsyncFrames");
  }
  if (!(await probeAsyncFrames())) return;

  async function userFrameMarker() {
    await $`exit 7`;
  }
  let err: Error | undefined;
  try {
    await userFrameMarker();
  } catch (e) {
    err = e as Error;
  }
  assert(err != null, "expected command to reject");
  assertStringIncludes(err.stack ?? "", "userFrameMarker");
});

Deno.test("should error in the shell when the command can't be found", async () => {
  const output = await $`nonexistentcommanddaxtest`.noThrow().stderr("piped");
  assertEquals(output.code, 127);
  assertEquals(output.stderr, "dax: nonexistentcommanddaxtest: command not found\n");
});

Deno.test({
  name: "resolves a relative path command to its Windows PATHEXT extension",
  ignore: process.platform !== "win32",
  fn: async () => {
    await withTempDir(async (tempDir) => {
      const binaryCopy = tempDir.join("my-dax-test-binary.exe");
      fs.copyFileSync(process.execPath, binaryCopy.toString());
      // reference the binary by its relative path without the .exe extension
      const result = await $`./my-dax-test-binary --version`.stdout("piped");
      assertEquals(result.code, 0);
      assert(result.stdout.length > 0);
    });
  },
});

Deno.test("throws when providing an object that doesn't override toString", async () => {
  {
    const obj1 = {};
    assertThrows(
      () => $`echo ${obj1}`,
      Error,
      "Failed resolving expression in command. Provided object does not override `toString()`.",
    );
  }
  {
    const obj2 = {
      toString() {
        return "1";
      },
    };
    const result = await $`echo ${obj2}`.text();
    assertEquals(result, "1");
  }
  class Test {
    toString() {
      return "1";
    }
  }
  {
    const result = await $`echo ${new Test()}`.text();
    assertEquals(result, "1");
  }
});

Deno.test("should change the cwd, but only in the shell", async () => {
  const output = await $`cd src ; deno eval 'console.log(Deno.cwd());'`.stdout("piped");
  const standardizedOutput = output.stdout.trim().replace(/\\/g, "/");
  assertEquals(standardizedOutput.endsWith("src"), true, standardizedOutput);
});

Deno.test("cwd accepts a file URL", async () => {
  const srcUrl = new URL("./src/", import.meta.url);
  const output = (await $`pwd`.cwd(srcUrl).text()).replace(/\\/g, "/").replace(/\/$/, "");
  assert(output.endsWith("/src"), output);
});

Deno.test("allow setting env", async () => {
  const output = await $`echo $test`.env("test", "123").text();
  assertEquals(output, "123");
});

Deno.test("allow setting multiple env", async () => {
  const output = await $`echo $test$other`.env({
    test: "123",
    other: "456",
  }).text();
  assertEquals(output, "123456");
});

Deno.test("set var for command", async () => {
  const output = await $`test=123 echo $test ; echo $test`
    .env("test", "456")
    .text();
  assertEquals(output, "123\n456");
});

Deno.test("variable substitution", async () => {
  const output = await $`deno eval "console.log($TEST);"`.env("TEST", "123").text();
  assertEquals(output.trim(), "123");
});

Deno.test("quoted variable with spaces", async () => {
  const output = await $`echo "$test"`.env("test", "one two").text();
  assertEquals(output, "one two");
});

Deno.test("quoted multiple variables with spaces", async () => {
  const output = await $`echo "$test $other"`.env({
    test: "one two",
    other: "three four",
  }).text();
  assertEquals(output, "one two three four");
});

Deno.test("unquoted empty variable as the whole command is a no-op", async () => {
  // an unset variable expands to nothing, leaving no command word to run
  // (the leading `unset` keeps this independent of the ambient environment)
  const unset = await $`unset DAX_EMPTY_VAR_TEST && $DAX_EMPTY_VAR_TEST`
    .noThrow().stdout("piped").stderr("piped");
  assertEquals(unset.code, 0);
  assertEquals(unset.stdout, "");
  assertEquals(unset.stderr, "");
  // ...as does one explicitly set to an empty value
  const empty = await $`export DAX_EMPTY_VAR_TEST= && $DAX_EMPTY_VAR_TEST`
    .noThrow().stdout("piped").stderr("piped");
  assertEquals(empty.code, 0);
  assertEquals(empty.stdout, "");
  assertEquals(empty.stderr, "");

  // quoting instead keeps an empty command name, which isn't found (same as bash)
  const quoted = await $`unset DAX_EMPTY_VAR_TEST && "$DAX_EMPTY_VAR_TEST"`
    .noThrow().stdout("piped").stderr("piped");
  assertEquals(quoted.code, 127);
  assertEquals(quoted.stdout, "");
  assertEquals(quoted.stderr, "dax: : command not found\n");
});

Deno.test("stdoutJson", async () => {
  const output = await $`deno eval "console.log(JSON.stringify({ test: 5 }));"`.stdout("piped");
  assertEquals(output.stdoutJson, { test: 5 });
  assertEquals(output.stdoutJson === output.stdoutJson, true); // should be memoized
});

Deno.test("CommandBuilder#json()", async () => {
  const output = await $`deno eval "console.log(JSON.stringify({ test: 5 }));"`.json();
  assertEquals(output, { test: 5 });
});

Deno.test("CommandBuilder#json('stderr')", async () => {
  const output = await $`deno eval "console.error(JSON.stringify({ test: 5 }));"`.json("stderr");
  assertEquals(output, { test: 5 });
});

Deno.test("stderrJson", async () => {
  const output = await $`deno eval "console.error(JSON.stringify({ test: 5 }));"`.stderr("piped");
  assertEquals(output.stderrJson, { test: 5 });
  assertEquals(output.stderrJson === output.stderrJson, true); // should be memoized
});

Deno.test("stderr text", async () => {
  const result = await $`deno eval "console.error(1)"`.env("NO_COLOR", "1").text("stderr");
  assertEquals(result, "1");
});

Deno.test("should handle interpolation", async () => {
  const output = await $`deno eval 'console.log(${5});'`.stdout("piped");
  assertEquals(output.code, 0);
  assertEquals(output.stdout, "5\n");
});

Deno.test("should handle interpolation beside args", async () => {
  const value = "a/b";
  const text = await $`echo ${value}/c`.text();
  assertEquals(text, "a/b/c");
});

Deno.test("should handle providing array of arguments", async () => {
  const args = [1, "2", "test   test"];
  const text = await $`deno eval 'console.log(Deno.args)' ${args}`.text();
  assertEquals(text, `[ "1", "2", "test   test" ]`);
});

Deno.test("raw should handle providing array of arguments", async () => {
  const args = [1, "2", "test   test"];
  const text = await $.raw`deno eval 'console.log(Deno.args)' ${args}`.text();
  assertEquals(text, `[ "1", "2", "test", "test" ]`);
});

Deno.test("raw should handle text provided", async () => {
  const text = await $.raw`deno eval 'console.log(Deno.args)' ${"testing this   out"}`.text();
  assertEquals(text, `[ "testing", "this", "out" ]`);
});

Deno.test("raw should handle command result", async () => {
  const result = await $`echo '1   2   3'`.stdout("piped");
  const text = await $.raw`deno eval 'console.log(Deno.args)' ${result}`.text();
  assertEquals(text, `[ "1", "2", "3" ]`);
});

Deno.test("rawArg should handle arguments", async () => {
  const text = await $`echo ${$.rawArg("1   2   3")}`.text();
  assertEquals(text, `1 2 3`);
});

Deno.test("should handle boolean list 'or'", async () => {
  {
    const output = await $`deno eval 'Deno.exit(1)' || deno eval 'console.log(5)'`.text();
    assertEquals(output, "5");
  }
  {
    const output = await $`deno eval 'Deno.exit(1)' || deno eval 'Deno.exit(2)' || deno eval 'Deno.exit(3)'`
      .noThrow()
      .stdout("piped");
    assertEquals(output.stdout, "");
    assertEquals(output.code, 3);
  }
});

Deno.test("should handle boolean list 'and'", async () => {
  {
    const output = await $`deno eval 'Deno.exit(5)' && echo 2`.noThrow().stdout("piped");
    assertEquals(output.code, 5);
    assertEquals(output.stdout, "");
  }
  {
    const output = await $`deno eval 'Deno.exit(0)' && echo 5 && echo 6`.stdout("piped");
    assertEquals(output.code, 0);
    assertEquals(output.stdout.trim(), "5\n6");
  }
});

Deno.test("should support custom command handlers", async () => {
  const builder = new CommandBuilder()
    .registerCommand("zardoz-speaks", async (context) => {
      if (context.args.length != 1) {
        return context.error("zardoz-speaks: expected 1 argument");
      }
      await context.stdout.writeLine(`zardoz speaks to ${context.args[0]}`);
      return {
        code: 0,
      };
    })
    .registerCommands({
      "true": () => Promise.resolve({ code: 0 }),
      "false": () => Promise.resolve({ code: 1 }),
    }).stderr("piped").stdout("piped");

  {
    const result = await builder.command("zardoz-speaks").noThrow();
    assertEquals(result.code, 1);
    assertEquals(result.stderr, "zardoz-speaks: expected 1 argument\n");
  }
  {
    const result = await builder.command("zardoz-speaks to you").noThrow();
    assertEquals(result.code, 1);
    assertEquals(result.stderr, "zardoz-speaks: expected 1 argument\n");
  }
  {
    const result = await builder.command("zardoz-speaks you").noThrow();
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "zardoz speaks to you\n");
  }
  {
    const result = await builder.command("true && echo yup").noThrow();
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "yup\n");
  }
  {
    const result = await builder.command("false && echo nope").noThrow();
    assertEquals(result.code, 1);
    assertEquals(result.stdout, "");
  }
});

Deno.test("null command", async () => {
  {
    const result = await $`:`.noThrow().stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "");
  }
  {
    const result = await $`: ignored args && echo ok`.noThrow().stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "ok\n");
  }
  {
    const result = await $`: && echo yes || echo no`.noThrow().stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "yes\n");
  }
});

Deno.test("should not allow invalid command names", () => {
  const builder = new CommandBuilder();
  const hax: CommandHandler = (context: CommandContext) => {
    context.stdout.writeLine("h4x!1!");
    return {
      code: 0,
    };
  };

  assertThrows(
    () => builder.registerCommand("/dev/null", hax),
    Error,
    "Invalid command name",
  );
  assertThrows(
    () => builder.registerCommand("*", hax),
    Error,
    "Invalid command name",
  );
});

Deno.test("should unregister commands", async () => {
  const builder = new CommandBuilder().unregisterCommand("export").noThrow();
  const output = await builder.command("export somewhere").stderr("piped");
  assertEquals(output.code, 127);
  assertEquals(output.stderr, "dax: export: command not found\n");
});

Deno.test("sleep command", async () => {
  const start = performance.now();
  const result = await $`sleep 0.2 && echo 1`.text();
  const end = performance.now();
  assertEquals(result, "1");
  assertEquals(end - start > 190, true);
});

Deno.test("test command", async (t) => {
  await fs.promises.writeFile("zero.dat", new Uint8Array());
  await fs.promises.writeFile("non-zero.dat", new Uint8Array([242]));
  if (process.platform !== "win32") {
    await fs.promises.symlink("zero.dat", "linked.dat");
  }

  await t.step("test -e", async () => {
    const result = await $`test -e zero.dat`.noThrow();
    assertEquals(result.code, 0);
  });
  await t.step("test -f", async () => {
    const result = await $`test -f zero.dat`.noThrow();
    assertEquals(result.code, 0, "should be a file");
  });
  await t.step("test -f on non-file", async () => {
    const result = await $`test -f ${process.cwd()}`.noThrow().stderr("piped");
    assertEquals(result.code, 1, "should not be a file");
    assertEquals(result.stderr, "");
  });
  await t.step("test -d", async () => {
    const result = await $`test -d ${process.cwd()}`.noThrow();
    assertEquals(result.code, 0, `${process.cwd()} should be a directory`);
  });
  await t.step("test -d on non-directory", async () => {
    const result = await $`test -d zero.dat`.noThrow().stderr("piped");
    assertEquals(result.code, 1, "should not be a directory");
    assertEquals(result.stderr, "");
  });
  await t.step("test -s", async () => {
    const result = await $`test -s non-zero.dat`.noThrow().stderr("piped");
    assertEquals(result.code, 0, "should be > 0");
    assertEquals(result.stderr, "");
  });
  await t.step("test -s on zero-length file", async () => {
    const result = await $`test -s zero.dat`.noThrow().stderr("piped");
    assertEquals(result.code, 1, "should fail as file is zero-sized");
    assertEquals(result.stderr, "");
  });
  if (process.platform !== "win32") {
    await t.step("test -L", async () => {
      const result = await $`test -L linked.dat`.noThrow();
      assertEquals(result.code, 0, "should be a symlink");
    });
  }
  await t.step("test -L on a non-symlink", async () => {
    const result = await $`test -L zero.dat`.noThrow().stderr("piped");
    assertEquals(result.code, 1, "should fail as not a symlink");
    assertEquals(result.stderr, "");
  });
  await t.step("should error on unsupported test type", async () => {
    const result = await $`test -z zero.dat`.noThrow().stderr("piped");
    assertEquals(result.code, 2, "should have exit code 2");
    assertEquals(result.stderr, "test: unsupported test type\n");
  });
  await t.step("should error with not enough arguments", async () => {
    const result = await $`test`.noThrow().stderr("piped");
    assertEquals(result.code, 2, "should have exit code 2");
    assertEquals(result.stderr, "test: expected 2 arguments\n");
  });
  await t.step("should error with too many arguments", async () => {
    const result = await $`test -f a b c`.noThrow().stderr("piped");
    assertEquals(result.code, 2, "should have exit code 2");
    assertEquals(result.stderr, "test: expected 2 arguments\n");
  });
  await t.step("should work with boolean: pass && ..", async () => {
    const result = await $`test -f zero.dat && echo yup`.noThrow().stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "yup\n");
  });
  await t.step("should work with boolean: fail && ..", async () => {
    const result = await $`test -f ${process.cwd()} && echo nope`.noThrow().stdout("piped");
    assertEquals(result.code, 1, "should have exit code 1");
    assertEquals(result.stdout, "");
  });
  await t.step("should work with boolean: pass || ..", async () => {
    const result = await $`test -f zero.dat || echo nope`.noThrow().stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "");
  });
  await t.step("should work with boolean: fail || ..", async () => {
    const result = await $`test -f ${process.cwd()} || echo yup`.noThrow().stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "yup\n");
  });

  if (process.platform !== "win32") {
    await fs.promises.rm("linked.dat");
  }
  await fs.promises.rm("zero.dat");
  await fs.promises.rm("non-zero.dat");
});

Deno.test("exit command", async () => {
  {
    const result = await $`exit`.noThrow();
    assertEquals(result.code, 1);
  }
  {
    const result = await $`exit 0`.noThrow();
    assertEquals(result.code, 0);
  }
  {
    const result = await $`exit 255`.noThrow();
    assertEquals(result.code, 255);
  }
  {
    const result = await $`exit 256`.noThrow();
    assertEquals(result.code, 0);
  }
  {
    const result = await $`exit 257`.noThrow();
    assertEquals(result.code, 1);
  }
  {
    const result = await $`exit -1`.noThrow();
    assertEquals(result.code, 255);
  }
  {
    const result = await $`exit zardoz`.noThrow().stderr("piped");
    assertEquals(result.code, 2);
    assertEquals(result.stderr, "exit: numeric argument required.\n");
  }
  {
    const result = await $`exit 1 1`.noThrow().stderr("piped");
    assertEquals(result.code, 2);
    assertEquals(result.stderr, "exit: too many arguments\n");
  }
  // test noThrow with exit code
  {
    const result = await $`exit 255`.noThrow(255);
    assertEquals(result.code, 255);
  }
  {
    const result = await $`exit 255`.noThrow(254, 255);
    assertEquals(result.code, 255);
  }
  {
    await assertRejects(() => $`exit 255`.noThrow(254));
  }
});

Deno.test("should provide result from one command to another", async () => {
  const result = await $`echo 1`.stdout("piped");
  const result2 = await $`echo ${result}`.stdout("piped");
  assertEquals(result2.stdout, "1\n");
});

Deno.test("should actually change the environment when using .exportEnv()", async () => {
  const originalDir = process.cwd();
  try {
    const srcDir = path.resolve("./src");
    await $`cd src && export SOME_VALUE=5 && OTHER_VALUE=6`.exportEnv();
    assertEquals(process.cwd(), srcDir);
    assertEquals(process.env.SOME_VALUE, "5");
    assertEquals(process.env.OTHER_VALUE, undefined);
  } finally {
    process.chdir(originalDir);
  }
});

Deno.test("exporting env should modify real environment when something changed via the api", async () => {
  const previousCwd = process.cwd();
  const envName = "SHELL_TEST_ENV_SET";
  try {
    await $`echo 2`
      .cwd("./src")
      .env(envName, "123")
      .exportEnv();
    assertEquals(process.env[envName], "123");
    assertEquals(process.cwd().slice(-3), "src");
  } finally {
    delete process.env[envName];
    process.chdir(previousCwd);
  }
});

Deno.test("env should be clean slate when clearEnv is set", async () => {
  {
    const text = await $`printenv`.clearEnv().text();
    assertEquals(text, "");
  }
  const denoPath = await which("deno", whichRealEnv);
  if (denoPath == null) throw new Error("deno binary not found on PATH");
  process.env.SHELL_TVAR = "123";
  try {
    const text = await $`deno eval --no-config 'console.log("SHELL_TVAR: " + Deno.env.get("SHELL_TVAR"))'`
      .clearEnv()
      .registerCommand("deno", createExecutableCommand(denoPath))
      .text();
    assertEquals(text, "SHELL_TVAR: undefined");
  } finally {
    delete process.env.SHELL_TVAR;
  }
});

Deno.test("createExecutableCommand prepends args from options", async () => {
  const denoPath = await which("deno", whichRealEnv);
  if (denoPath == null) throw new Error("deno binary not found on PATH");
  const text = await $`deno-eval 'console.log("hi: " + Deno.args.join(","))' a b`
    .registerCommand("deno-eval", createExecutableCommand(denoPath, { args: ["eval", "--no-config"] }))
    .text();
  assertEquals(text, "hi: a,b");
});

Deno.test("createExecutableCommand without options behaves as before", async () => {
  const denoPath = await which("deno", whichRealEnv);
  if (denoPath == null) throw new Error("deno binary not found on PATH");
  const text = await $`my-deno eval --no-config 'console.log("ok")'`
    .registerCommand("my-deno", createExecutableCommand(denoPath))
    .text();
  assertEquals(text, "ok");
});

Deno.test("clearEnv + exportEnv should not clear out real environment", async () => {
  const denoPath = await which("deno", whichRealEnv);
  if (denoPath == null) throw new Error("deno binary not found on PATH");
  process.env.SHELL_TVAR = "123";
  try {
    const text =
      await $`deno eval --no-config 'console.log("VAR: " + Deno.env.get("SHELL_TVAR") + " VAR2: " + Deno.env.get("SHELL_TVAR2"))'`
        .env("SHELL_TVAR2", "shake it shake")
        .clearEnv()
        .registerCommand("deno", createExecutableCommand(denoPath))
        .exportEnv()
        .text();
    assertEquals(text, "VAR: undefined VAR2: shake it shake");
    assertEquals(process.env.SHELL_TVAR2, "shake it shake");
  } finally {
    delete process.env.SHELL_TVAR;
    delete process.env.SHELL_TVAR2;
  }
});

Deno.test("setting an empty env var", async () => {
  const text = await $`VAR= deno eval 'console.log("VAR: " + Deno.env.get("VAR"))'`.text();
  assertEquals(text, "VAR: ");
});

Deno.test("unsetting env var", async () => {
  const text = await $`unset VAR && deno eval 'console.log("VAR: " + Deno.env.get("VAR"))'`
    .env("VAR", "1")
    .text();
  assertEquals(text, "VAR: undefined");
});

Deno.test("unsetting multiple env vars", async () => {
  const text =
    await $`unset VAR1 VAR2 && deno eval 'console.log("VAR: " + Deno.env.get("VAR1") + Deno.env.get("VAR2") + Deno.env.get("VAR3"))'`
      .env({
        "VAR1": "test",
        "VAR2": "test",
        "VAR3": "test",
      })
      .text();
  assertEquals(text, "VAR: undefinedundefinedtest");
});

Deno.test("unsetting multiple shell vars", async () => {
  const text = await $`VAR1=1 && VAR2=2 && VAR3=3 && VAR4=4 && unset VAR1 VAR4 && echo $VAR1 $VAR2 $VAR3 $VAR4`
    .text();
  assertEquals(text, "2 3");
});

Deno.test("unsetting shell var with -v", async () => {
  const text = await $`VAR1=1 && unset -v VAR1 && echo $VAR1 test`
    .text();
  assertEquals(text, "test");
});

Deno.test("unsetting with no args", async () => {
  const text = await $`unset && echo test`
    .text();
  assertEquals(text, "test");
});

Deno.test("unset with -f should error", async () => {
  const result = await $`unset -f VAR1 && echo $VAR1`
    .env({ "VAR1": "test" })
    .stdout("piped")
    .stderr("piped")
    .noThrow();
  assertEquals(result.code, 1);
  assertEquals(result.stderr, "unset: unsupported flag: -f\n");
  assertEquals(result.stdout, "");
});

Deno.test("cwd should be resolved based on cwd at time of method call and not execution", async () => {
  await withTempDir(async (tempDir) => {
    await tempDir.join("./src/sub_dir").ensureDir();
    const command = $`echo $PWD`.cwd("./src");
    process.chdir("./src/sub_dir");
    const result = await command.text();
    assertEquals(result.slice(-3), "src");
  });
});

Deno.test("should handle the PWD variable", async () => {
  const srcDir = path.resolve("./src");
  {
    const output = await $`cd src && echo $PWD `.text();
    assertEquals(output, srcDir);
  }
  {
    // changing PWD should affect this
    const output = await $`PWD=$PWD/src && echo $PWD `.text();
    assertEquals(output, srcDir);
  }
});

Deno.test("tilde expansion", async () => {
  const envVarName = process.platform === "win32" ? "USERPROFILE" : "HOME";
  {
    const text = await $`echo ~/home`.env(envVarName, "/var").text();
    assertEquals(text, `/var/home`);
  }
  {
    await assertRejects(
      async () => {
        await $`echo ~/home`.env(envVarName, undefined).text();
      },
      Error,
      `Failed resolving home directory for tilde expansion ('${envVarName}' env var not set).`,
    );
  }
});

Deno.test("timeout", async () => {
  const command = $`deno eval 'await new Promise(resolve => setTimeout(resolve, 10_000));'`
    .timeout(200);
  await assertRejects(async () => await command, Error, "Timed out with exit code: 124");

  const result = await command.noThrow();
  assertEquals(result.code, 124);
});

Deno.test("abort", async () => {
  const command = $`echo 1 && sleep 100 && echo 2`;
  await assertRejects(
    async () => {
      const child = command.spawn();
      child.kill();
      await child;
    },
    Error,
    "Aborted with exit code: 124",
  );

  const child = command.noThrow().spawn();
  child.kill();
  const result = await child;
  assertEquals(result.code, 124);
});

Deno.test("piping to stdin", async (t) => {
  await t.step("reader", async () => {
    const bytes = new TextEncoder().encode("test\n");
    const result =
      await $`deno eval "const b = new Uint8Array(4); await Deno.stdin.read(b); await Deno.stdout.write(b);"`
        .stdin(new Buffer(bytes))
        .text();
    assertEquals(result, "test");
  });

  await t.step("string", async () => {
    const command = $`deno eval "const b = new Uint8Array(4); await Deno.stdin.read(b); await Deno.stdout.write(b);"`
      .stdinText("test\n");
    // should support calling multiple times
    assertEquals(await command.text(), "test");
    assertEquals(await command.text(), "test");
  });

  await t.step("Uint8Array", async () => {
    const result =
      await $`deno eval "const b = new Uint8Array(4); await Deno.stdin.read(b); await Deno.stdout.write(b);"`
        .stdin(new TextEncoder().encode("test\n"))
        .text();
    assertEquals(result, "test");
  });

  await t.step("readable stream", async () => {
    const child = $`echo 1 && echo 2`.stdout("piped").spawn();
    const result = await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
      .stdin(child.stdout())
      .text();
    assertEquals(result, "1\n2");
  });

  await t.step("Path", async () => {
    await using tempDir = usingTempDir();
    const tempFile = tempDir.join("temp_file.txt");
    const fileText = "1 testing this out\n".repeat(1_000);
    tempFile.writeSync(fileText);
    const output = await $`cat`.stdin(tempFile).text();
    assertEquals(output, fileText.trim());
  });

  await t.step("command via stdin", async () => {
    const child = $`echo 1 && echo 2`;
    const result = await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
      .stdin(child)
      .text();
    assertEquals(result, "1\n2");
  });

  await t.step("command that exits via stdin", async () => {
    const child = $`echo 1 && echo 2 && exit 1`;
    const result = await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
      .stdin(child)
      .stderr("piped")
      .noThrow();
    assertEquals(result.code, 1);
    assertEquals(result.stderr, "stdin pipe broken. Exited with code: 1\n");
  });

  // the slow stdout keeps the command from completing after the process
  // exits, which is when the stdin pipe finds out the process is gone
  const slowWritable = (onWrite?: () => void) =>
    new WritableStream<Uint8Array>({
      async write() {
        onWrite?.();
        await sleep(500);
      },
    });

  await t.step("stdin closes after the process exits", async () => {
    const hasOutput = Promise.withResolvers<void>();
    const stdin = new ReadableStream<Uint8Array>({
      async start(controller) {
        // the process exits right after its output
        await hasOutput.promise;
        await sleep(100);
        controller.close();
      },
    });
    const result = await $`deno eval 'console.log(1)'`
      .stdin(stdin)
      .stdout(slowWritable(() => hasOutput.resolve()))
      .stderr("piped")
      .noThrow();
    assertEquals(result.stderr, "");
    assertEquals(result.code, 0);
  });

  await t.step("stdin writes after the process exits", async () => {
    const stdin = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await sleep(20);
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const result = await $`deno eval 'console.log(1)'`
      .stdin(stdin)
      .stdout(slowWritable())
      .stderr("piped")
      .noThrow();
    assertEquals(result.stderr, "");
    assertEquals(result.code, 0);
  });

  await t.step("pipe sequence where the last command exits before reading everything", async () => {
    const writeLargeOutput = "const data = new Uint8Array(1024 * 1024);"
      + "for (let i = 0; i < 13; i++) {"
      + "  let written = 0;"
      + "  while (written < data.length) written += await Deno.stdout.write(data.subarray(written));"
      + "}";
    const readSomeInput = "await Deno.stdin.read(new Uint8Array(10)); console.log(1);";
    const result = await $`deno eval ${writeLargeOutput} | deno eval ${readSomeInput}`
      .stdout("piped")
      .stderr("piped")
      .noThrow();
    assertEquals(result.stderr, "");
    assertEquals(result.stdout, "1\n");
    assertEquals(result.code, 0);
  });
});

Deno.test("pipe", async () => {
  {
    const result = await $`echo 1 && echo 2`
      .pipe($`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stderr.writable);'`)
      .stderr("piped")
      .stdout("piped")
      .spawn();
    assertEquals(result.stdout, "");
    assertEquals(result.stderr, "1\n2\n");
  }
});

Deno.test("piping to a writable and the command fails", async () => {
  const chunks = [];
  let wasClosed = false;
  const writableStream = new WritableStream({
    write(chunk) {
      chunks.push(chunk);
    },
    close() {
      wasClosed = true;
    },
  });
  await $`echo 1 ; exit 1`.stdout(writableStream).noThrow();
  assertEquals(chunks.length, 1);
  assert(wasClosed);
});

Deno.test("piping to a writable and the command fails and throws", async () => {
  const chunks = [];
  let wasClosed = false;
  const writableStream = new WritableStream({
    write(chunk) {
      chunks.push(chunk);
    },
    close() {
      wasClosed = true;
    },
  });
  let didThrow = false;
  try {
    await $`echo 1 ; exit 1`.stdout(writableStream);
  } catch {
    didThrow = true;
  }
  assert(didThrow);
  assertEquals(chunks.length, 1);
  assert(wasClosed);
});

Deno.test("piping to a writable that throws", async () => {
  const writableStream = new WritableStream({
    write(_chunk) {
      throw new Error("failed");
    },
  });
  const result = await $`echo 1`.stdout(writableStream).stderr("piped").noThrow();
  assertEquals(result.code, 1);
  assertEquals(result.stderr, "echo: failed\n");
});

Deno.test("piping stdout/stderr to a file", async () => {
  await withTempDir(async (tempDir) => {
    const tempFile = tempDir.join("temp_file.txt");
    await $`echo 1`.stdout(tempFile);
    assertEquals(tempFile.readTextSync(), "1\n");
  });

  await withTempDir(async (tempDir) => {
    const tempFile = tempDir.join("temp_file.txt");
    await $`deno eval 'console.error(1);'`
      .env("NO_COLOR", "1")
      .stderr(tempFile);
    assertEquals(tempFile.readTextSync(), "1\n");
  });

  await withTempDir(async (tempDir) => {
    const tempFile = tempDir.join("temp_file.txt");
    const file = tempFile.openSync({ write: true, create: true, truncate: true });
    try {
      await $`deno eval "console.log('1234\\n'.repeat(1_000));"`.stdout(file.writable);
    } finally {
      file.close();
    }
    const text = tempFile.readTextSync();
    // last \n for the console.log itself
    assertEquals(text, "1234\n".repeat(1_000) + "\n");
  });
});

Deno.test("spawning a command twice that has stdin set to a Reader should error", async () => {
  const bytes = new TextEncoder().encode("test\n");
  const command = $`deno eval "const b = new Uint8Array(4); await Deno.stdin.read(b); await Deno.stdout.write(b);"`
    .stdin(new Buffer(bytes));
  const result = await command.text();
  assertEquals(result, "test");
  await assertRejects(
    () => command.text(),
    Error,
    "Cannot spawn command. Stdin was already consumed when a previous command using the same stdin "
      + "was spawned. You need to call `.stdin(...)` again with a new value before spawning.",
  );
});

Deno.test("streaming api not piped", async () => {
  const child = $`echo 1 && echo 2`.spawn();
  assertThrows(
    () => child.stdout(),
    Error,
    `No pipe available. Ensure stdout is "piped" (not "inheritPiped") and combinedOutput is not enabled.`,
  );
  assertThrows(
    () => child.stderr(),
    Error,
    `No pipe available. Ensure stderr is "piped" (not "inheritPiped") and combinedOutput is not enabled.`,
  );
  await child;
});

Deno.test("streaming api then non-streaming should error", async () => {
  const child = $`echo 1 && echo 2`.stdout("piped").stderr("piped").spawn();
  const stdout = readerFromStreamReader(child.stdout().getReader());
  const stderr = readerFromStreamReader(child.stderr().getReader());
  const result = await child;
  // ensure these are all read to prevent issues with sanitizers
  await readAll(stdout);
  await readAll(stderr);

  assertThrows(
    () => {
      result.stdout;
    },
    Error,
    "Stdout was streamed to another source and is no longer available.",
  );
  assertThrows(
    () => {
      result.stderr;
    },
    Error,
    "Stderr was streamed to another source and is no longer available.",
  );
});

Deno.test("streaming api", async () => {
  // stdout
  {
    const child = $`echo 1 && echo 2`.stdout("piped").spawn();
    const text = await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
      .stdin(child.stdout())
      .text();
    assertEquals(text, "1\n2");
  }

  // stderr
  {
    const child = $`deno eval -q 'console.error(1); console.error(2)'`
      .env("NO_COLOR", "1")
      .stderr("piped")
      .spawn();
    const text = await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
      .stdin(child.stderr())
      .text();
    assertEquals(text, "1\n2");
  }

  // both
  {
    const child = $`deno eval -q 'console.log(1); setTimeout(() => console.error(2), 10)'`
      .stdout("piped")
      .stderr("piped")
      .spawn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let hasClosed = false;
        read(child.stdout().getReader());
        read(child.stderr().getReader());

        async function read(reader: ReadableStreamDefaultReader<Uint8Array>) {
          while (true) {
            const v = await reader.read();
            if (v.value != null) {
              controller.enqueue(v.value);
            } else if (v.done) {
              if (!hasClosed) {
                controller.close();
                hasClosed = true;
              }
              return;
            }
          }
        }
      },
    });
    const text = await $`deno eval -q 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
      .stdin(stream)
      .text();
    assertEquals(text, "1\n2");
  }
});

Deno.test("streaming api errors while streaming", async () => {
  {
    const child = $`echo 1 && echo 2 && exit 1`.stdout("piped").spawn();
    const stdout = child.stdout();

    await assertRejects(
      async () => {
        await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
          .stdin(stdout)
          .text();
      },
      Error,
      "Exited with code: 1",
    );
  }

  {
    const child = $`echo 1 && echo 2 && sleep 0.6 && exit 1`.stdout("piped").spawn();
    const stdout = child.stdout();

    const result = await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`
      .stdin(stdout)
      .noThrow()
      .stdout("piped")
      .stderr("piped")
      .spawn();
    assertEquals(result.stderr, "stdin pipe broken. Exited with code: 1\n");
    assertEquals(result.stdout, "1\n2\n");
  }
});

Deno.test("streaming api stdin not used in provided command", async () => {
  const child = $`echo 1 && sleep 90 && exit 1`.stdout("piped").spawn();
  const stdout = child.stdout();

  const text = await $`deno eval 'console.log(1)'`
    .stdin(stdout)
    .text();
  assertEquals(text, "1");
  child.kill();
  await assertRejects(
    async () => {
      await child;
    },
    Error,
    "Aborted with exit code: 124",
  );
});

Deno.test("streaming api no buffers overwrite", async () => {
  const child = $`echo 1 && sleep 0.1 && echo 2 && echo 3`.stdout("piped").spawn();
  const stdout = child.stdout();
  // wait for the child to finish so the stream fills up
  await child;

  // now start reading it. The data should not be corrupted
  let text = "";
  for await (const chunk of stdout.pipeThrough(new TextDecoderStream())) {
    text += chunk;
  }
  assertEquals(text, "1\n2\n3\n");
});

Deno.test("command args", async () => {
  const input = "testing   'this   out";
  const result = await new CommandBuilder()
    .command(["echo", input])
    .stdout("piped");
  assertEquals(result.stdout.trim(), input);
  // should be properly escaped here too
  assertEquals(await $`echo ${result}`.text(), input);
});

Deno.test("command .lines()", async () => {
  const result = await $`echo 1 && echo 2`.lines();
  assertEquals(result, ["1", "2"]);
});

Deno.test("command .lines() with no output", async () => {
  const result = await $`true`.lines();
  assertEquals(result, []);
});

Deno.test("command .lines() strips \\r\\n", async () => {
  const result = await $`deno eval ${'await Deno.stdout.write(new TextEncoder().encode("1\\r\\n2\\r\\n"))'}`.lines();
  assertEquals(result, ["1", "2"]);
});

Deno.test("command .lines() matches .linesIter()", async () => {
  for (const text of ["", "1\n2\n", "1\n2", "1\n\n2\n", "\n", "1\r\n2\r\n", "1\r\n2", "\r\n"]) {
    const cmd = $`deno eval ${"await Deno.stdout.write(new TextEncoder().encode(" + JSON.stringify(text) + "))"}`;
    const iter: string[] = [];
    for await (const line of cmd.linesIter()) {
      iter.push(line);
    }
    assertEquals(await cmd.lines(), iter, `mismatch for ${JSON.stringify(text)}`);
  }
});

Deno.test("command .lines('stderr')", async () => {
  const result = await $`deno eval "console.error(1); console.error(2)"`.env("NO_COLOR", "1").lines("stderr");
  assertEquals(result, ["1", "2"]);
});

Deno.test("command .lines('combined')", async () => {
  const result = await $`deno eval "console.log(1); console.error(2)"`.lines("combined");
  assertEquals(result.sort(), ["1", "2"]);
});

Deno.test("command .linesIter() - basic", async () => {
  const lines: string[] = [];
  for await (const line of $`echo 1 && echo 2`.linesIter()) {
    lines.push(line);
  }
  assertEquals(lines, ["1", "2"]);
});

Deno.test("command .linesIter() - drops only trailing blank line from final newline", async () => {
  const cases: { input: string; expected: string[] }[] = [
    // trailing newline is not a blank line
    { input: "a\nb\n", expected: ["a", "b"] },
    // no trailing newline
    { input: "a\nb", expected: ["a", "b"] },
    // \r\n line endings
    { input: "a\r\nb\r\n", expected: ["a", "b"] },
    // embedded blank lines are preserved
    { input: "a\n\nb", expected: ["a", "", "b"] },
    // double trailing newline drops only the final blank
    { input: "a\n\n", expected: ["a", ""] },
    // standalone \r is part of the line
    { input: "a\rb\n", expected: ["a\rb"] },
    // empty output
    { input: "", expected: [] },
    // single newline
    { input: "\n", expected: [""] },
    // \r\n only
    { input: "\r\n", expected: [""] },
    // mixed endings
    { input: "a\nb\r\nc\n", expected: ["a", "b", "c"] },
  ];
  for (const { input, expected } of cases) {
    const lines: string[] = [];
    const cmd = $`deno eval ${`await Deno.stdout.write(new TextEncoder().encode(${JSON.stringify(input)}));`}`;
    for await (const line of cmd.linesIter()) {
      lines.push(line);
    }
    assertEquals(lines, expected, `input ${JSON.stringify(input)}`);
  }
});

Deno.test("command .linesIter('stderr')", async () => {
  const lines: string[] = [];
  const cmd = $`deno eval "console.error('a'); console.error('b')"`.env("NO_COLOR", "1");
  for await (const line of cmd.linesIter("stderr")) {
    lines.push(line);
  }
  assertEquals(lines, ["a", "b"]);
});

Deno.test("command .linesIter() - streams across read-buffer boundaries", async () => {
  // build ~200KB across ~2000 lines with mixed \n and \r\n, larger than
  // typical pipe read-buffer sizes, to exercise line-crossing behavior.
  const expected: string[] = [];
  const parts: string[] = [];
  for (let i = 0; i < 2000; i++) {
    const line = `line-${i}-` + "x".repeat((i % 97) + 5);
    expected.push(line);
    parts.push(line);
    parts.push(i % 2 === 0 ? "\n" : "\r\n");
  }
  const payload = parts.join("");
  // write payload via stdin and cat it back — avoids command-line size limits.
  const lines: string[] = [];
  for await (const line of $`cat`.stdinText(payload).linesIter()) {
    lines.push(line);
  }
  assertEquals(lines, expected);
});

Deno.test("command .linesIter() - handles multi-byte UTF-8 split across chunk boundaries", async () => {
  // enough characters to cross pipe-buffer boundaries where a single
  // code point can straddle two reads.
  const expected: string[] = [];
  const parts: string[] = [];
  for (let i = 0; i < 5000; i++) {
    const line = `これはテスト-${i}`;
    expected.push(line);
    parts.push(line);
    parts.push("\n");
  }
  const payload = parts.join("");
  const lines: string[] = [];
  for await (const line of $`cat`.stdinText(payload).linesIter()) {
    lines.push(line);
  }
  assertEquals(lines, expected);
});

Deno.test("command .linesIter() - streams lazily (yields before process exits)", async () => {
  // emit a line, sleep, emit another — ensure we get the first line
  // before the process finishes.
  const script = `
    const enc = new TextEncoder();
    await Deno.stdout.write(enc.encode("first\\n"));
    await new Promise((r) => setTimeout(r, 200));
    await Deno.stdout.write(enc.encode("second\\n"));
  `;
  const timestamps: number[] = [];
  const lines: string[] = [];
  const start = Date.now();
  for await (const line of $`deno eval ${script}`.linesIter()) {
    timestamps.push(Date.now() - start);
    lines.push(line);
  }
  assertEquals(lines, ["first", "second"]);
  // first line should arrive meaningfully before the second; allow slack for
  // process startup and CI jitter but enforce there's a gap.
  assert(
    timestamps[1] - timestamps[0] >= 100,
    `expected a gap between lines, got ${timestamps[0]}ms and ${timestamps[1]}ms`,
  );
});

Deno.test("command .linesIter() - early break kills child and doesn't throw", async () => {
  // a long-running command that would otherwise never finish on its own.
  const script = `
    const enc = new TextEncoder();
    while (true) {
      await Deno.stdout.write(enc.encode("tick\\n"));
      await new Promise((r) => setTimeout(r, 20));
    }
  `;
  let count = 0;
  for await (const line of $`deno eval ${script}`.linesIter()) {
    assertEquals(line, "tick");
    if (++count >= 3) break;
  }
  assertEquals(count, 3);
});

Deno.test("command .linesIter() - throws on non-zero exit when fully consumed", async () => {
  await assertRejects(
    async () => {
      for await (const _line of $`deno eval "console.log('x'); Deno.exit(1)"`.linesIter()) {
        // consume all
      }
    },
    Error,
  );
});

Deno.test("command .linesIter() - noThrow suppresses non-zero exit error", async () => {
  const lines: string[] = [];
  for await (const line of $`deno eval "console.log('x'); Deno.exit(1)"`.noThrow().linesIter()) {
    lines.push(line);
  }
  assertEquals(lines, ["x"]);
});

Deno.test("command .linesIter() - works when stdout already set to piped", async () => {
  const lines: string[] = [];
  for await (const line of $`echo hi`.stdout("piped").linesIter()) {
    lines.push(line);
  }
  assertEquals(lines, ["hi"]);
});

Deno.test("command .linesIter() - no output yields nothing", async () => {
  const lines: string[] = [];
  for await (const line of $`deno eval ""`.linesIter()) {
    lines.push(line);
  }
  assertEquals(lines, []);
});

Deno.test("piping in command", async () => {
  await withTempDir(async (tempDir) => {
    const result = await $`echo 1 | cat - > output.txt`.cwd(tempDir).text();
    assertEquals(result, "");
    assertEquals(tempDir.join("output.txt").readTextSync(), "1\n");
  });
  {
    const result = await $`echo 1 | cat -`.text();
    assertEquals(result, "1");
  }
  {
    const result = await $`echo 1 && echo 2 | cat -`.text();
    assertEquals(result, "1\n2");
  }
  {
    const result = await $`echo 1 || echo 2 | cat -`.text();
    assertEquals(result, "1");
  }
});

Deno.test("subshells", async () => {
  {
    const result = await $`(echo 1 && echo 2) | cat -`.text();
    assertEquals(result, "1\n2");
  }
  {
    const result = await $`(echo 1 && echo 2) && echo 3`.text();
    assertEquals(result, "1\n2\n3");
  }
  {
    const result = await $`(echo 1 && echo 2) || echo 3`.text();
    assertEquals(result, "1\n2");
  }
  {
    const result = await $`echo 1 && (echo 2 || echo 3)`.text();
    assertEquals(result, "1\n2");
  }
  {
    const result = await $`echo 1 && (echo 2 && echo 3) || echo 4`.text();
    assertEquals(result, "1\n2\n3");
  }
  {
    const result = await $`echo 1 && (echo 2 || echo 3) && echo 4`.text();
    assertEquals(result, "1\n2\n4");
  }
  // exiting shouldn't exit the parent
  {
    const result = await $`echo 1 && (echo 2 && exit 0 && echo 3) && echo 4`.text();
    assertEquals(result, "1\n2\n4");
  }
  {
    const result = await $`echo 1 && (echo 2 && exit 1 && echo 3) || echo 4`.text();
    assertEquals(result, "1\n2\n4");
  }
  // shouldn't change the environment either
  {
    assertEquals(await $`export VAR=5 && echo $VAR`.text(), "5"); // for reference
    const result = await $`(export VAR=5) && echo $VAR`.text();
    assertEquals(result, "");
  }
  {
    const result = await $`echo 1 && (echo 2 && export VAR=5 && echo $VAR) && echo $VAR`.text();
    assertEquals(result, "1\n2\n5\n");
  }
  await withTempDir(async (tempDir) => {
    const subDir = tempDir.join("subDir");
    subDir.mkdirSync();
    const result = await $`(cd subDir && pwd) && pwd`.cwd(tempDir).text();
    assertEquals(result, `${subDir}\n${tempDir}`);
  });
});

Deno.test("subshells: changes are visible within but do not leak to the parent (sequential path)", async () => {
  // these all reach the subshell through the sequential (`;`/top-level) path,
  // where the body runs in the parent context historically and leaked; bash
  // isolates every one of them.

  // a no-op env var prefix: visible inside, gone outside (bash: `in[1]` then `out[]`)
  {
    const result = await $`( FOO=1 $(true); echo "in[$FOO]" ); echo "out[$FOO]"`.noThrow().stdout("piped").text();
    assertEquals(result, "in[1]\nout[]");
  }
  // a bare shell var assignment does not overwrite the parent's (bash: `[1]`)
  {
    const result = await $`X=1; ( X=9 ); echo "[$X]"`.noThrow().stdout("piped").text();
    assertEquals(result, "[1]");
  }
  // an export does not leak (bash: `[]`)
  {
    const result = await $`( export FOO=1 ); echo "[$FOO]"`.noThrow().stdout("piped").text();
    assertEquals(result, "[]");
  }
  // a cd does not move the parent's cwd
  await withTempDir(async (tempDir) => {
    const subDir = tempDir.join("subDir");
    subDir.mkdirSync();
    const result = await $`( cd subDir ) && pwd`.cwd(tempDir).text();
    assertEquals(result, `${tempDir}`);
  });
  // a shell option change (`set -e`) does not leak: the subsequent `false`
  // must not abort the parent list, so `reached` still prints
  {
    const result = await $`set +e; ( set -e ); false; echo reached`.noThrow().stdout("piped").text();
    assertEquals(result, "reached");
  }
});

Deno.test("output redirects", async () => {
  await withTempDir(async (tempDir) => {
    // absolute
    const tempFile = tempDir.join("temp_file.txt");
    await $`echo 1 > ${tempFile}`;
    assertEquals(tempFile.readTextSync(), "1\n");
    tempFile.removeSync();

    // relative
    await $`echo 2 > ./temp_file.txt`;
    assertEquals(tempFile.readTextSync(), "2\n");

    // changing directories then relative
    await $`mkdir sub_dir && cd sub_dir && echo 3 > ./temp_file.txt`;
    assertEquals(tempDir.join("sub_dir/temp_file.txt").readTextSync(), "3\n");

    // stderr
    await $`deno eval 'console.log(2); console.error(5);' 2> ./temp_file.txt`.env("NO_COLOR", "1");
    assertEquals(tempFile.readTextSync(), "5\n");

    // append
    await $`deno eval 'console.error(1);' 2> ./temp_file.txt && echo 2 >> ./temp_file.txt && echo 3 >> ./temp_file.txt`
      .env("NO_COLOR", "1");
    assertEquals(tempFile.readTextSync(), "1\n2\n3\n");

    // /dev/null
    assertEquals(await $`echo 1 > /dev/null`.text(), "");
    assertEquals(await $`deno eval 'console.error(1); console.log(2)' 2> /dev/null`.env("NO_COLOR", "1").text(), "2");

    // not supported fd
    {
      const result = await $`echo 1 3> file.txt`.noThrow().stderr("piped");
      assertEquals(result.code, 1);
      assertEquals(result.stderr, "only redirecting to stdout (1) and stderr (2) is supported\n");
    }

    // multiple words
    {
      const result = await $`echo 1 > $var`.env("var", "testing this").noThrow().stderr("piped");
      assertEquals(result.code, 1);
      assertEquals(
        result.stderr,
        'redirect path must be 1 argument, but found 2 (testing this). Did you mean to quote it (ex. "testing this")?\n',
      );
    }

    // piping to a directory
    {
      const dir = tempDir.join("dir");
      dir.mkdirSync();
      const result = await $`echo 1 > ${dir}`.noThrow().stderr("piped");
      assertEquals(result.code, 1);
      assert(result.stderr.startsWith("failed opening file for redirect"));
    }

    {
      assertThrows(
        () => $`echo 1 > ${new TextEncoder()}`,
        Error,
        "Failed resolving expression in command. Unsupported object provided to output redirect.",
      );
    }
  });
});

Deno.test("output redirects with & (both stdout and stderr)", async () => {
  await withTempDir(async (tempDir) => {
    // Test that both streams really go to the same file
    const tempFile = tempDir.join("combined.txt");
    await $`deno eval 'console.log(1); console.error(2); console.log(3);' &> ./combined.txt`
      .cwd(tempDir)
      .env("NO_COLOR", "1");
    const content4 = tempFile.readTextSync();
    assertStringIncludes(content4, "1");
    assertStringIncludes(content4, "2");
    assertStringIncludes(content4, "3");

    // Test with /dev/null
    const result = await $`deno eval 'console.log("visible"); console.error("invisible");' &> /dev/null`
      .env("NO_COLOR", "1")
      .text();
    assertEquals(result, "");
  });
});

Deno.test("input redirects", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("Hi!");
    const text = await $`cat - < test.txt`.text();
    assertEquals(text, "Hi!");
  });
});

Deno.test("input redirects with provided object", async () => {
  {
    assertThrows(
      () => $`cat - < ${new TextEncoder()} && echo ${"test"}`,
      Error,
      "Failed resolving expression 1/2 in command. Unsupported object provided to input redirect.",
    );
  }
  // stream
  {
    const text = "testing".repeat(1000);
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const output = await $`cat - < ${stream}`.text();
    assertEquals(output, text);
  }
  // string
  {
    const text = "testing".repeat(1000);
    const output = await $`cat - < ${text}`.text();
    assertEquals(output, text);
  }
  // bytes
  {
    const text = "testing".repeat(1000);
    const bytes = new TextEncoder().encode(text);
    const output = await $`cat - < ${bytes}`.text();
    assertEquals(output, text);
  }
  // response
  {
    const text = "testing".repeat(1000);
    const response = new Response(text);
    const output = await $`cat - < ${response}`.text();
    assertEquals(output, text);
  }
  // file
  await withTempDir(async (tempDir) => {
    const text = "testing".repeat(1000);
    const filePath = tempDir.join("file.txt");
    filePath.writeSync(text);
    const file = filePath.openSync({ read: true });
    const output = await $`cat - < ${file}`.text();
    assertEquals(output, text);
  });
  // function
  {
    const text = "testing".repeat(1000);
    const response = new Response(text);
    const output = await $`cat - < ${() => response.body!}`.text();
    assertEquals(output, text);
  }
});

Deno.test("output redirect with provided object", async () => {
  await withTempDir(async (tempDir) => {
    const buffer = new Buffer();
    const pipedText = "testing\nthis\nout".repeat(1_000);
    tempDir.join("data.txt").writeSync(pipedText);
    await $`cat data.txt > ${toWritableStream(buffer)}`.cwd(tempDir);
    assertEquals(new TextDecoder().decode(buffer.bytes()), pipedText);
  });
  {
    const chunks = [];
    let wasClosed = false;
    const writableStream = new WritableStream({
      write(chunk) {
        chunks.push(chunk);
      },
      close() {
        wasClosed = true;
      },
    });
    let didThrow = false;
    try {
      await $`echo 1 > ${writableStream} ; exit 1`;
    } catch {
      didThrow = true;
    }
    assert(didThrow);
    assertEquals(chunks.length, 1);
    assert(wasClosed);
  }
  {
    const bytes = new Uint8Array(2);
    await $`echo 1 > ${bytes}`;
    assertEquals(new TextDecoder().decode(bytes), "1\n");
  }
  // overflow
  {
    const bytes = new Uint8Array(1);
    const result = await $`echo 1 > ${bytes}`.noThrow().stderr("piped");
    assertEquals(result.stderr, "echo: Overflow writing 2 bytes to Uint8Array (length: 1).\n");
    assertEquals(result.code, 1);
    assertEquals(bytes[0], 49);
  }
  // file
  await withTempDir(async (tempDir) => {
    const filePath = tempDir.join("file.txt");
    const file = filePath.openSync({ write: true, create: true, truncate: true });
    await $`echo testing > ${file}`;
    assertEquals(filePath.readTextSync(), "testing\n");
  });
  // function
  {
    const chunks: Uint8Array[] = [];
    const writableStream = new WritableStream({
      write(chunk) {
        chunks.push(chunk);
      },
    });
    await $`echo 1 > ${() => writableStream}`;
    assertEquals(chunks, [new Uint8Array([49, 10])]);
  }
  {
    assertThrows(
      () => $`echo 1 > ${"test.txt"}`,
      Error,
      "Failed resolving expression in command. Cannot provide strings to output "
        + "redirects. Did you mean to provide a path instead via the `$.path(...)` API?",
    );
  }
});

Deno.test("shebang support", async (t) => {
  await withTempDir(async (dir) => {
    const steps: Promise<boolean>[] = [];
    const step = (name: string, fn: () => Promise<void>) => {
      steps.push(t.step({
        name,
        fn,
        sanitizeExit: false,
        sanitizeOps: false,
        sanitizeResources: false,
      }));
    };

    step("with -S", async () => {
      dir.join("file.ts").writeSync(
        [
          "#!/usr/bin/env -S deno run",
          "console.log(5);",
        ].join("\n"),
      );
      const output = await $`./file.ts`
        .cwd(dir)
        .text();
      assertEquals(output, "5");
    });

    step("without -S and invalid", async () => {
      dir.join("file2.ts").writeSync(
        [
          "#!/usr/bin/env deno run",
          "console.log(5);",
        ].join("\n"),
      );
      await assertRejects(
        async () => {
          await $`./file2.ts`
            .cwd(dir)
            .text();
        },
        Error,
        "Exited with code: 127",
      );
    });

    step("without -S, but valid", async () => {
      dir.join("echo_stdin.ts").writeSync(
        [
          "#!/usr/bin/env -S deno run --allow-run",
          "await new Deno.Command('deno', { args: ['run', ...Deno.args] }).spawn();",
        ].join("\n"),
      );
      dir.join("file3.ts").writeSync(
        [
          "#!/usr/bin/env ./echo_stdin.ts",
          "console.log('Hello')",
        ].join("\n"),
      );
      const output = await $`./file3.ts`
        .cwd(dir)
        .text();
      assertEquals(output, "Hello");
    });

    step("relative sub dir", async () => {
      dir.join("echo_stdin2.ts").writeSync(
        [
          "#!/usr/bin/env -S deno run --allow-run",
          "await new Deno.Command('deno', { args: ['run', ...Deno.args] }).spawn();",
        ].join("\n"),
      );
      dir.join("sub/sub.ts").writeSync(
        [
          "#!/usr/bin/env ../echo_stdin2.ts",
          "console.log('Hello')",
        ].join("\n"),
      );
      const output = await $`./sub/sub.ts`
        .cwd(dir)
        .text();
      assertEquals(output, "Hello");
    });

    await Promise.all(steps);
  });
});

Deno.test("environment should be evaluated at command execution", async () => {
  const envName = "SHELL_TEST_ENV_SET";
  process.env[envName] = "1";
  try {
    const result = await $.raw`echo $${envName}`.text();
    assertEquals(result, "1");
  } finally {
    delete process.env[envName];
  }
  const result = await $.raw`echo $${envName}`.text();
  assertEquals(result, "");

  // check cwd
  const previousCwd = process.cwd();
  try {
    process.chdir("./src");
    const result = await $`echo $PWD`.text();
    assertEquals(result.slice(-3), "src");
  } finally {
    process.chdir(previousCwd);
  }
});

Deno.test("test remove", async () => {
  await withTempDir(async (dir) => {
    const emptyDir = dir.join("hello");
    const someFile = dir.join("a.txt");
    const notExists = dir.join("notexists");

    emptyDir.mkdirSync();
    someFile.writeSync("");

    // Remove empty directory or file
    await $`rm ${emptyDir}`;
    await $`rm ${someFile}`;
    assertEquals(emptyDir.existsSync(), false);
    assertEquals(someFile.existsSync(), false);

    // Remove a non-empty directory
    const nonEmptyDir = dir.join("a");
    nonEmptyDir.join("b").mkdirSync({ recursive: true });
    {
      const error = await $`rm ${nonEmptyDir}`.noThrow().stderr("piped").spawn()
        .then((r) => r.stderr);
      const expectedText = "rm: directory not empty, rmdir";
      assertEquals(error.substring(0, expectedText.length), expectedText);
    }
    {
      await $`rm -r ${nonEmptyDir}`;
      assertEquals(nonEmptyDir.existsSync(), false);
    }

    // Remove a directory that does not exist
    {
      const [error, code] = await $`rm ${notExists}`.noThrow().stderr("piped").spawn()
        .then((r) => [r.stderr, r.code] as const);
      const expectedText = "rm: no such file or directory, lstat";
      assertEquals(error.substring(0, expectedText.length), expectedText);
      assertEquals(code, 1);
    }
    {
      const [error, code] = await $`rm -Rf ${notExists}`.noThrow().stderr("piped").spawn()
        .then((r) => [r.stderr, r.code] as const);
      assertEquals(error, "");
      assertEquals(code, 0);
    }
  });
});

Deno.test("test mkdir", async () => {
  await withTempDir(async (dir) => {
    await $`mkdir ${dir}/a`;
    assert(dir.join("a").existsSync());

    {
      const error = await $`mkdir ${dir}/a`.noThrow().stderr("piped").spawn()
        .then(
          (r) => r.stderr,
        );
      const expecteError = "mkdir: cannot create directory";
      assertEquals(error.slice(0, expecteError.length), expecteError);
    }

    {
      const error = await $`mkdir ${dir}/b/c`.noThrow().stderr("piped").spawn()
        .then(
          (r) => r.stderr,
        );
      const expectedError = "mkdir: no such file or directory, mkdir";
      assertEquals(error.slice(0, expectedError.length), expectedError);
    }

    await $`mkdir -p ${dir}/b/c`;
    assert(await dir.join("b/c").exists());
  });
});

Deno.test("copy test", async () => {
  await withTempDir(async (dir) => {
    const file1 = dir.join("file1.txt");
    const file2 = dir.join("file2.txt");
    file1.writeSync("test");
    await $`cp ${file1} ${file2}`;

    assert(file1.existsSync());
    assert(file2.existsSync());

    const destDir = dir.join("dest");
    destDir.mkdirSync();
    await $`cp ${file1} ${file2} ${destDir}`;

    assert(file1.existsSync());
    assert(file2.existsSync());
    assert(destDir.join("file1.txt").existsSync());
    assert(destDir.join("file2.txt").existsSync());

    const newFile = dir.join("new.txt");
    newFile.writeSync("test");
    await $`cp ${newFile} ${destDir}`;

    assert(destDir.isDirSync());
    assert(newFile.existsSync());
    assert(destDir.join("new.txt").existsSync());

    assertEquals(
      await getStdErr($`cp ${file1} ${file2} non-existent`),
      "cp: target 'non-existent' is not a directory\n",
    );

    assertEquals(await getStdErr($`cp`), "cp: missing file operand\n");
    assertStringIncludes(await getStdErr($`cp ${file1}`), "cp: missing destination file operand after");

    assertEquals(await getStdErr($`cp`), "cp: missing file operand\n");
    assertStringIncludes(await getStdErr($`cp ${file1}`), "cp: missing destination file operand after");

    // recursive test
    destDir.join("sub_dir").mkdirSync();
    destDir.join("sub_dir", "sub.txt").writeSync("test");
    const destDir2 = dir.join("dest2");

    assertEquals(await getStdErr($`cp ${destDir} ${destDir2}`), "cp: source was a directory; maybe specify -r\n");
    assert(!destDir2.existsSync());

    await $`cp -r ${destDir} ${destDir2}`;
    assert(destDir2.existsSync());
    assert(destDir2.join("file1.txt").existsSync());
    assert(destDir2.join("file2.txt").existsSync());
    assert(destDir2.join("sub_dir", "sub.txt").existsSync());

    // copy again
    await $`cp -r ${destDir} ${destDir2}`;

    // try copying to a file
    assertStringIncludes(await getStdErr($`cp -r ${destDir} ${destDir2}/file1.txt`), "destination was a file");
  });
});

Deno.test("cp test2", async () => {
  await withTempDir(async (dir) => {
    await $`mkdir -p a/d1`;
    await $`mkdir -p a/d2`;
    await create("a/d1/f").then((f) => f.close());
    await $`cp a/d1/f a/d2`;
    assert(dir.join("a/d2/f").existsSync());
  });
});

Deno.test("cp -r with trailing dot copies directory contents", async () => {
  await withTempDir(async (dir) => {
    // https://github.com/denoland/deno_task_shell/issues/176
    await $`mkdir -p public/.well-known`;
    dir.join("public/index.html").writeSync("test");
    dir.join("public/.well-known/security.txt").writeSync("test");

    await $`mkdir dist`;
    await $`cp -r public/. dist/`;
    assert(!dir.join("dist/public").existsSync());
    assert(dir.join("dist/index.html").existsSync());
    assert(dir.join("dist/.well-known/security.txt").existsSync());

    // non-existent destination
    await $`cp -r public/. dist2`;
    assert(dir.join("dist2/index.html").existsSync());

    // "." as the entire source
    await $`mkdir dist3 && cd public && cp -r . ../dist3`;
    assert(dir.join("dist3/index.html").existsSync());
    assert(dir.join("dist3/.well-known/security.txt").existsSync());

    // refuses to copy '..' since the target would resolve to the
    // destination's parent directory
    assertEquals(
      await getStdErr($`cp -r public/.. dist`),
      "cp: cannot copy 'public/..': refusing to copy '..'\n",
    );
    assertEquals(
      await getStdErr($`cp -r .. dist`),
      "cp: cannot copy '..': refusing to copy '..'\n",
    );

    // refuses to copy a directory to itself since that would
    // truncate its files
    assertEquals(
      await getStdErr($`cp -r public/. public`),
      "cp: 'public/.' and 'public' are the same file\n",
    );
    assertEquals(dir.join("public/index.html").readTextSync(), "test");

    // same for copying a file to itself
    assertEquals(
      await getStdErr($`cp public/index.html public/index.html`),
      "cp: 'public/index.html' and 'public/index.html' are the same file\n",
    );
    assertEquals(dir.join("public/index.html").readTextSync(), "test");

    // refuses the root as a source since it has no name to place
    // inside the destination
    assertEquals(
      await getStdErr($`cp -r / dist`),
      "cp: cannot copy '/': the source has no final path component\n",
    );
  });
});

Deno.test("cp -r preserves relative symlinks", {
  ignore: process.platform === "win32", // creating symlinks on windows requires elevated privileges
}, async () => {
  await withTempDir(async (dir) => {
    // https://github.com/dsherret/dax/issues/410
    await $`mkdir src`;
    dir.join("src/real.so.1.0.0").writeSync("lib");
    await fs.promises.symlink("real.so.1.0.0", dir.join("src/real.so.1").toString());

    await $`cp -r src dest`;

    const linkPath = dir.join("dest/real.so.1");
    const stat = await fs.promises.lstat(linkPath.toString());
    assert(stat.isSymbolicLink(), "should be a symlink");
    // the target should be preserved as written, not resolved to an
    // absolute path into the source directory
    assertEquals(await fs.promises.readlink(linkPath.toString()), "real.so.1.0.0");
    assertEquals(linkPath.readTextSync(), "lib");
  });
});

Deno.test("move test", async () => {
  await withTempDir(async (dir) => {
    const file1 = dir.join("file1.txt");
    const file2 = dir.join("file2.txt");
    file1.writeSync("test");

    await $`mv ${file1} ${file2}`;
    assert(!file1.existsSync());
    assert(file2.existsSync());

    const destDir = dir.join("dest");
    file1.writeSync("test"); // recreate
    destDir.mkdirSync();
    await $`mv ${file1} ${file2} ${destDir}`;
    assert(!file1.existsSync());
    assert(!file2.existsSync());
    assert(destDir.join("file1.txt").existsSync());
    assert(destDir.join("file2.txt").existsSync());

    const newFile = dir.join("new.txt");
    newFile.writeSync("test");
    await $`mv ${newFile} ${destDir}`;
    assert(destDir.isDirSync());
    assert(!newFile.existsSync());
    assert(destDir.join("new.txt").existsSync());

    assertEquals(
      await getStdErr($`mv ${file1} ${file2} non-existent`),
      "mv: target 'non-existent' is not a directory\n",
    );

    assertEquals(await getStdErr($`mv`), "mv: missing operand\n");
    assertStringIncludes(await getStdErr($`mv ${file1}`), "mv: missing destination file operand after");

    // refuses to move '.' or '..' like GNU mv
    const otherDir = dir.join("other");
    otherDir.mkdirSync();
    assertEquals(
      await getStdErr($`mv dest/. other`),
      "mv: cannot move 'dest/.': refusing to move '.' or '..'\n",
    );
    assertEquals(
      await getStdErr($`mv .. other`),
      "mv: cannot move '..': refusing to move '.' or '..'\n",
    );
    assert(destDir.join("file1.txt").existsSync());

    // refuses the root as a source since it has no name to place
    // inside the destination
    assertEquals(
      await getStdErr($`mv / other`),
      "mv: cannot move '/': the source has no final path component\n",
    );
  });
});

Deno.test("pwd: pwd", async () => {
  assertEquals(await $`pwd`.text(), process.cwd());
});

Deno.test("touch test", async () => {
  await withTempDir(async (dir) => {
    await $`touch a`;
    assert(dir.join("a").existsSync());
    await $`touch a`;
    assert(dir.join("a").existsSync());

    await $`touch b c`;
    assert(dir.join("b").existsSync());
    assert(dir.join("c").existsSync());

    await $`mkdir subdir && cd subdir && touch a`;
    assert(dir.join("subdir/a").existsSync());

    assertEquals(await getStdErr($`touch`), "touch: missing file operand\n");

    assertEquals(await getStdErr($`touch --test hello`), "touch: unsupported flag: --test\n");
  });
});

Deno.test("cat", async () => {
  await withTempDir(async (tempDir) => {
    await fs.promises.writeFile("hello", "hello world");
    assertEquals(
      await $`cat hello`.text(),
      "hello world",
    );
    assertEquals(
      // absolute path
      await $`cat ${tempDir.join("hello")}`.text(),
      "hello world",
    );
    await fs.promises.writeFile("hello2", "hello world2");
    assertEquals(
      await $`cat hello hello2`.text(),
      "hello worldhello world2",
    );
    assertEquals(
      await $`cat`.stdinText("helloz").text(),
      "helloz",
    );
    assertEquals(
      await $`cat -`.stdinText("helloz").text(),
      "helloz",
    );
    assertEquals(
      await $`cat hello - hello2`.stdinText("helloz").text(),
      "hello worldhellozhello world2",
    );
    {
      const result = await $`cat -`.stderr("piped").noThrow();
      assertEquals(result.code, 1);
      assertEquals(result.stderr, "cat: not supported. stdin was 'inherit'\n");
    }
    {
      const result = await $`cat -`.stdin("null").stderr("piped").noThrow();
      assertEquals(result.code, 1);
      assertEquals(result.stderr, "cat: not supported. stdin was 'null'\n");
    }
  });
});

Deno.test("printenv", async () => {
  {
    const result = await $`printenv`.env("hello", "world").env("ab", "cd").text();
    if (process.platform === "win32") {
      assertMatch(result, /HELLO=world/);
      assertMatch(result, /AB=cd/);
    } else {
      assertMatch(result, /hello=world/);
      assertMatch(result, /ab=cd/);
    }
  }
  {
    const result = await $`printenv hello ab`.env("hello", "world").env("ab", "cd").stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "world\ncd\n");
  }
  if (process.platform === "win32") {
    // windows is case insensitive
    const result = await $`printenv HeLlO aB`.env("hello", "world").env("ab", "cd").stdout("piped");
    assertEquals(result.code, 0);
    assertEquals(result.stdout, "world\ncd\n");
  }
  {
    const result = await $`printenv hello doesntExist`.env("hello", "world").env("ab", "cd").noThrow().stdout("piped");
    assertEquals(result.code, 1);
    assertEquals(result.stdout, "world\n");
  }
});

Deno.test("should give nice error message when cwd directory does not exist", async () => {
  await assertRejects(
    async () => {
      await $`deno eval 'console.log(5)'`.cwd("./non_existent/directory");
    },
    Error,
    "Failed to launch command because the cwd does not exist",
  );
});

Deno.test("should error creating a command signal", () => {
  assertThrows(
    () => {
      new (KillSignal as any)();
    },
    Error,
    "Constructing instances of KillSignal is not permitted.",
  );
});

Deno.test("kill signal: a throwing listener doesn't stop dispatch to the remaining listeners", () => {
  // capture the rethrows instead of letting them become uncaught errors
  const scheduled: (() => void)[] = [];
  const originalQueueMicrotask = globalThis.queueMicrotask;
  globalThis.queueMicrotask = (fn: () => void) => scheduled.push(fn);
  try {
    const controller = new KillController();
    controller.signal.addListener(() => {
      throw new Error("listener error");
    });
    const received: Signal[] = [];
    controller.signal.addListener((signal) => received.push(signal));
    controller.kill("SIGTERM"); // must not throw
    assertEquals(received, ["SIGTERM"]);
    assertEquals(scheduled.length, 1);
    assertThrows(() => scheduled[0](), Error, "listener error");
  } finally {
    globalThis.queueMicrotask = originalQueueMicrotask;
  }
});

Deno.test("kill signal: a listener removing itself doesn't skip the next listener", () => {
  const controller = new KillController();
  const received: Signal[] = [];
  const selfRemoving = () => {
    controller.signal.removeListener(selfRemoving);
  };
  controller.signal.addListener(selfRemoving);
  controller.signal.addListener((signal) => received.push(signal));
  controller.kill("SIGTERM");
  assertEquals(received, ["SIGTERM"]);
});

Deno.test("should receive signal when listening", { ignore: process.platform !== "linux" }, async () => {
  const p =
    $`deno eval 'Deno.addSignalListener("SIGINT", () => console.log("RECEIVED SIGINT")); console.log("started"); setTimeout(() => {}, 10_000)'`
      .noThrow()
      .stdout("piped")
      .spawn();
  await sleep(100);
  p.kill("SIGINT");
  await sleep(30);
  // now terminate it
  p.kill("SIGKILL");
  assertEquals((await p).stdout, "started\nRECEIVED SIGINT\n");
});

Deno.test("signal listening in registered commands", async () => {
  const commandBuilder = new CommandBuilder().noThrow().registerCommand("listen", (handler) => {
    return new Promise((resolve) => {
      function listener(signal: Signal) {
        if (signal === "SIGKILL") {
          resolve({
            code: 135,
          });
          handler.signal.removeListener(listener);
        } else {
          handler.stderr.writeLine(signal);
        }
      }

      handler.signal.addListener(listener);
    });
  });
  const $local = mk$(commandBuilder);

  {
    const child = $local`listen`.stderr("piped").spawn();
    await sleep(5); // let the command start up
    child.kill("SIGINT");
    child.kill("SIGBREAK");
    child.kill("SIGKILL");

    const result = await child;
    assertEquals(result.code, 135);
    assertEquals(result.stderr, "SIGINT\nSIGBREAK\n");
  }

  {
    // now try killing while running and having a command launch afterwards on failure
    const child = $local`listen || echo 1`.stderr("piped").spawn();
    await sleep(5); // let the command start up
    child.kill("SIGINT");
    child.kill("SIGBREAK");
    child.kill("SIGKILL");

    const result = await child;
    // exit code should be the abort code in this case because it tried
    // to launch `echo 1` after the command was killed
    assertEquals(result.code, 124);
    assertEquals(result.stderr, "SIGINT\nSIGBREAK\n");
  }
});

Deno.test("should support setting a command signal", async () => {
  const controller = new KillController();
  const commandBuilder = new CommandBuilder().signal(controller.signal).noThrow();
  const $local = mk$(commandBuilder);
  const startTime = new Date().getTime();

  const processes = [
    $local`sleep 100s`.spawn(),
    $local`sleep 100s`.spawn(),
    $local`sleep 100s`.spawn(),
    // this will be triggered as well because this signal
    // will be linked to the parent signal
    $local`sleep 100s`.signal(new KillController().signal),
  ];

  const subController = new KillController();
  const p = $local`sleep 100s`.signal(subController.signal).spawn();

  await sleep(5);

  subController.kill();

  await p;

  const restPromise = Promise.all(processes);
  await ensurePromiseNotResolved(restPromise);

  controller.kill();

  await restPromise;
  const endTime = new Date().getTime();
  assert(endTime - startTime < 1000);
});

Deno.test("ensure KillController readme example works", async () => {
  const controller = new KillController();
  const signal = controller.signal;
  const startTime = new Date().getTime();

  const promise = Promise.all([
    $`sleep 1000s`.signal(signal),
    $`sleep 2000s`.signal(signal),
    $`sleep 3000s`.signal(signal),
  ]);

  sleep(5).then(() => controller.kill("SIGKILL"));

  await assertRejects(() => promise, Error, "Aborted with exit code: 124");
  const endTime = new Date().getTime();
  assert(endTime - startTime < 1000);
});

Deno.test("should support AbortSignal in command signal", async () => {
  const controller = new AbortController();
  const startTime = Date.now();

  const promise = $`sleep 100s`.signal(controller.signal).noThrow();

  sleep(5).then(() => controller.abort());

  const result = await promise;
  assertEquals(result.code, 124);
  assert(Date.now() - startTime < 1000);
});

Deno.test("should support already-aborted AbortSignal in command signal", async () => {
  const controller = new AbortController();
  controller.abort();

  const result = await $`sleep 100s`.signal(controller.signal).noThrow();
  assertEquals(result.code, 124);
});

Deno.test("should support already-killed KillSignal in command signal", async () => {
  const controller = new KillController();
  controller.kill();

  const result = await $`sleep 100s`.signal(controller.signal).noThrow();
  assertEquals(result.code, 124);
});

Deno.test("should support AbortSignal chained with KillSignal", async () => {
  const abortController = new AbortController();
  const commandBuilder = new CommandBuilder().signal(abortController.signal).noThrow();
  const $local = mk$(commandBuilder);
  const startTime = Date.now();

  const processes = [
    $local`sleep 100s`.spawn(),
    $local`sleep 100s`.spawn(),
  ];

  sleep(5).then(() => abortController.abort());

  await Promise.all(processes);
  assert(Date.now() - startTime < 1000);
});

Deno.test("glob", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const out = (await $`cat *.txt`.captureCombined(true)).combined;
    assertEquals(out, "test\ntest2\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const out = (await $`cat test?.txt`.questionGlob().captureCombined(true)).combined;
    assertEquals(out, "test2\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("testa.txt").writeSync("testa\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const out = (await $`cat test[0-9].txt`.captureCombined(true)).combined;
    assertEquals(out, "test2\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("testa.txt").writeSync("testa\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const out = (await $`cat test[!a-z].txt`.captureCombined(true)).combined;
    assertEquals(out, "test2\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("testa.txt").writeSync("testa\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const out = (await $`cat test[a-z].txt`.captureCombined(true)).combined;
    assertEquals(out, "testa\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("sub_dir/sub").mkdirSync({ recursive: true });
    tempDir.join("sub_dir/sub/1.txt").writeSync("1\n");
    tempDir.join("sub_dir/2.txt").writeSync("2\n");
    tempDir.join("sub_dir/other.ts").writeSync("other\n");
    tempDir.join("3.txt").writeSync("3\n");
    const out = (await $`cat */*.txt`.captureCombined(true)).combined;
    assertEquals(out, "2\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("sub_dir/sub").mkdirSync({ recursive: true });
    tempDir.join("sub_dir/sub/1.txt").writeSync("1\n");
    tempDir.join("sub_dir/2.txt").writeSync("2\n");
    tempDir.join("sub_dir/other.ts").writeSync("other\n");
    tempDir.join("3.txt").writeSync("3\n");
    const out = (await $`cat **/*.txt`.captureCombined(true)).combined;
    assertEquals(out, "3\n2\n1\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("sub_dir/sub").mkdirSync({ recursive: true });
    tempDir.join("sub_dir/sub/1.txt").writeSync("1\n");
    tempDir.join("sub_dir/2.txt").writeSync("2\n");
    tempDir.join("sub_dir/other.ts").writeSync("other\n");
    tempDir.join("3.txt").writeSync("3\n");
    const out = (await $`cat $PWD/**/*.txt`.captureCombined(true)).combined;
    assertEquals(out, "3\n2\n1\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("dir").mkdirSync();
    tempDir.join("dir/1.txt").writeSync("1\n");
    tempDir.join("dir_1.txt").writeSync("2\n");
    const out = (await $`cat dir*1.txt`.captureCombined(true)).combined;
    assertEquals(out, "2\n");
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const combined = (await $`cat *.ts`.failglob().noThrow().captureCombined(true)).combined;
    assert(
      combined.match(/glob: no matches found '[^\']+\*\.ts'/) != null,
      combined,
    );
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("test2.txt").writeSync("test2\n");

    const combined = (await $`cat [].ts`.failglob().noThrow().captureCombined(true)).combined;
    assert(
      combined.match(/glob: no matches found '[^\']+\.ts'/) != null,
      combined,
    );
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const combined = (await $`cat *.ts || echo 2`.failglob().noThrow().captureCombined(true)).combined;
    assert(
      combined.match(/glob: no matches found '[^\']+\*\.ts'[\s\S]*2\n/) != null,
      combined,
    );
  });

  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const combined = (await $`cat *.ts 2> /dev/null || echo 2`.noThrow().captureCombined(true)).combined;
    assertEquals(combined, "2\n");
  });
});

Deno.test("glob case insensitive", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("TEST.txt").writeSync("test\n");
    tempDir.join("testa.txt").writeSync("testa\n");
    tempDir.join("test2.txt").writeSync("test2\n");
    const out = (await $`cat tes*.txt`.captureCombined(true)).combined;
    assertEquals(out, "test\ntest2\ntesta\n");
  });
});

Deno.test("glob escapes", async () => {
  // no escape
  await withTempDir(async (tempDir) => {
    tempDir.join("[test].txt").writeSync("test\n");
    tempDir.join("t.txt").writeSync("t\n");
    const out = (await $`cat [test].txt`.captureCombined(true)).combined;
    assertEquals(out, "t\n");
  });

  // escape
  await withTempDir(async (tempDir) => {
    tempDir.join("[test].txt").writeSync("test\n");
    tempDir.join("t.txt").writeSync("t\n");
    const out = (await $`cat [[]test[]].txt`.captureCombined(true)).combined;
    assertEquals(out, "test\n");
  });

  // single quotes
  await withTempDir(async (tempDir) => {
    tempDir.join("[test].txt").writeSync("test\n");
    tempDir.join("t.txt").writeSync("t\n");
    const out = (await $`cat '[test].txt'`.captureCombined(true)).combined;
    assertEquals(out, "test\n");
  });

  // double quotes
  await withTempDir(async (tempDir) => {
    tempDir.join("[test].txt").writeSync("test\n");
    tempDir.join("t.txt").writeSync("t\n");
    const out = (await $`cat "[test].txt"`.captureCombined(true)).combined;
    assertEquals(out, "test\n");
  });

  // mix
  await withTempDir(async (tempDir) => {
    tempDir.join("[test].txt").writeSync("test\n");
    tempDir.join("t.txt").writeSync("t\n");
    const out = (await $`cat "["test"]".txt`.captureCombined(true)).combined;
    assertEquals(out, "test\n");
  });
});

Deno.test("should support empty quoted string", async () => {
  const output = await $`echo '' test ''`.text();
  assertEquals(output, " test ");
});

Deno.test("command builder interpolation - basic", async () => {
  const cmd = $`echo 1`;
  assertEquals(await $`echo ${cmd}`.text(), "1");
});

Deno.test("command builder interpolation - multiple", async () => {
  const cmd1 = $`echo 1`;
  const cmd2 = $`echo 2`;
  const cmd3 = $`echo 3`;
  assertEquals(await $`echo ${cmd1} ${cmd2} ${cmd3}`.text(), "1 2 3");
});

Deno.test("command builder interpolation - array", async () => {
  const cmds = [$`echo 1`, $`echo 2`];
  assertEquals(await $`echo ${cmds}`.text(), "1 2");
});

Deno.test("command builder interpolation - inside quotes", async () => {
  const cmd = $`echo 1`;
  assertEquals(await $`echo 'example ${cmd} example'`.text(), "example 1 example");
  assertEquals(await $`echo "example ${cmd} example"`.text(), "example 1 example");
});

Deno.test("command builder interpolation - adjacent to text", async () => {
  const cmd = $`echo 1`;
  assertEquals(await $`echo a${cmd}b`.text(), "a1b");
});

Deno.test("command builder interpolation - nested", async () => {
  const inner = $`echo 1`;
  const middle = $`echo ${inner} 2`;
  assertEquals(await $`echo ${middle} 3`.text(), "1 2 3");
});

Deno.test("command builder interpolation - raw template", async () => {
  const cmd = $`echo 1`;
  assertEquals(await $.raw`echo ${cmd}`.text(), "1");
});

Deno.test("command builder interpolation - normalizes whitespace like command substitution", async () => {
  const cmd = $`cat`.stdinText("1\n2\n");
  assertEquals(await $`echo ${cmd}`.text(), "1 2");
  assertEquals(await $`echo 'example ${cmd} example'`.text(), "example 1 2 example");
});

Deno.test("command builder interpolation - runs once per interpolation site", async () => {
  let runCount = 0;
  const cmd = $`echo 1`.beforeCommandSync(() => {
    runCount++;
  });
  assertEquals(await $`echo ${cmd} ${cmd}`.text(), "1 1");
  assertEquals(runCount, 2);
});

Deno.test("command builder interpolation - not executed when short-circuited", async () => {
  let runCount = 0;
  const cmd = $`echo 1`.beforeCommandSync(() => {
    runCount++;
  });

  // the exit command ends the whole list
  const exitResult = await $`exit 1 && echo ${cmd}`.noThrow();
  assertEquals(exitResult.code, 1);
  assertEquals(runCount, 0);

  // && short-circuits on failure
  const result = await $`test -f non-existent && echo ${cmd}`.noThrow();
  assertEquals(result.code, 1);
  assertEquals(runCount, 0);

  // || evaluates the right side on failure
  assertEquals(await $`test -f non-existent || echo ${cmd}`.text(), "1");
  assertEquals(runCount, 1);
});

Deno.test("command builder interpolation - failure fails the outer command", async () => {
  const cmd = $`exit 5`;
  const result = await $`echo ${cmd}`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 5);
  assertStringIncludes(result.stderr, "failed evaluating interpolated command `exit 5`. Exited with code: 5");
  assertEquals(result.stdout, "");
});

Deno.test("command builder interpolation - inner noThrow swallows the failure", async () => {
  const cmd = $`exit 5`.noThrow();
  assertEquals(await $`echo a${cmd}b`.text(), "ab");
});

Deno.test("command builder interpolation - stderr goes to the outer command's stderr", async () => {
  const cmd = $`deno eval -q 'console.error("inner-err"); console.log("out");'`;
  const result = await $`echo ${cmd}`.stdout("piped").stderr("piped");
  assertEquals(result.stdout, "out\n");
  assertEquals(result.stderr, "inner-err\n");
});

Deno.test("command builder interpolation - explicitly configured stderr is respected", async () => {
  const cmd = $`deno eval -q 'console.error("inner-err"); console.log("out");'`.stderr("null");
  const result = await $`echo ${cmd}`.stdout("piped").stderr("piped");
  assertEquals(result.stdout, "out\n");
  assertEquals(result.stderr, "");
});

Deno.test("command builder interpolation - inherited-and-piped stderr goes to the outer command's stderr", async () => {
  const cmd = $`deno eval -q 'console.error("inner-err"); console.log("out");'`.stderr("inheritPiped");
  const result = await $`echo ${cmd}`.stdout("piped").stderr("piped");
  assertEquals(result.stdout, "out\n");
  assertEquals(result.stderr, "inner-err\n");
});

Deno.test("command builder interpolation - uses its own configuration", async () => {
  await withTempDir(async (tempDir) => {
    const cmd = $`pwd`.cwd(tempDir.toString());
    const expected = await cmd.text();
    assertEquals(await $`echo ${cmd}`.text(), expected);
  });
});

Deno.test("command builder interpolation - env var value", async () => {
  const cmd = $`echo abc`;
  assertEquals(await $`VAR=${cmd} printenv VAR`.text(), "abc");
});

Deno.test("command builder interpolation - input redirect", async () => {
  const cmd = $`echo 1`;
  assertEquals(await $`cat < ${cmd}`.text(), "1");
});

Deno.test("command builder interpolation - killing the outer command kills the inner command", async () => {
  const cmd = $`sleep 100`;
  const child = $`echo ${cmd}`.stdout("piped").stderr("piped").spawn();
  await sleep(200); // give the inner command time to start
  child.kill();
  const start = Date.now();
  await assertRejects(() => child, ShellError, "Aborted");
  assert(Date.now() - start < 5_000, "should have been killed quickly");
});

Deno.test("command builder interpolation - unquoted output word-splits into args, quoted stays one arg", async () => {
  const cmd = $`echo '1   2'`;
  const printArgs = "console.log(JSON.stringify(Deno.args))";
  assertEquals(JSON.parse(await $`deno eval -q ${printArgs} ${cmd}`.text()), ["1", "2"]);
  assertEquals(JSON.parse(await $`deno eval -q ${printArgs} "${cmd}"`.text()), ["1 2"]);
});

Deno.test("command builder interpolation - pipeline and command name positions", async () => {
  assertEquals(await $`echo ${$`echo hi`} | cat`.text(), "hi");
  assertEquals(await $`${$`echo echo`} hi`.text(), "hi");
});

Deno.test("command builder interpolation - runs once per brace expansion", async () => {
  let runCount = 0;
  const cmd = $`echo 1`.beforeCommandSync(() => {
    runCount++;
  });
  assertEquals(await $`echo {a,b}${cmd}`.text(), "a1 b1");
  assertEquals(runCount, 2);
});

Deno.test("command builder interpolation - empty output as the whole command is a no-op", async () => {
  const result = await $`${$`echo`}`.noThrow();
  assertEquals(result.code, 0);
});

Deno.test("command builder interpolation - builder without a command errors instead of hanging", async () => {
  const result = await $`echo ${new CommandBuilder()}`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "A command must be set");
});

Deno.test("then's onrejected does not handle a throw from its own onfulfilled", async () => {
  // matches the Promise spec—`.then(a, b)` never routes a throw from `a` to
  // `b`, unlike the `.then(a).catch(b)` shape this previously used
  await assertRejects(
    () =>
      $`echo 1`.stdout("null").then(() => {
        throw new Error("boom");
      }, () => "recovered") as Promise<unknown>,
    Error,
    "boom",
  );
});

Deno.test("awaiting a command builder without a command rejects", async () => {
  await assertRejects(
    async () => {
      await new CommandBuilder();
    },
    Error,
    "A command must be set before it can be spawned.",
  );
});

Deno.test("command builder interpolation - builder from a beforeCommand callback", async () => {
  let captured: CommandBuilder | undefined;
  await $`echo inner`.stdout("null").beforeCommand((builder) => {
    captured = builder;
  });
  assertEquals(await $`echo ${captured!}`.text(), "inner");
});

Deno.test("command builder interpolation - inner command reached after the outer was killed is killed immediately", async () => {
  await withTempDir(async (tempDir) => {
    const markerPath = tempDir.join("marker.txt");
    // the substitution ahead of it delays the inner command until after the
    // kill below, so it starts out of an already aborted signal
    const inner = $`sleep 1 && echo ran > ${markerPath}`;
    const child = $`echo $(sleep 0.5) ${inner}`.stdout("piped").stderr("piped").spawn();
    const start = Date.now();
    child.kill();
    await assertRejects(() => child, ShellError, "Aborted");
    assert(Date.now() - start < 5_000, "should have been killed quickly");
    // give it well past the inner command's sleep to write the marker
    await sleep(1_500);
    assertEquals(markerPath.existsSync(), false, "the inner command should not have run to completion");
  });
});

Deno.test("command builder interpolation - killing the outer command kills an input redirect command", async () => {
  const child = $`cat < ${$`sleep 100`}`.stdout("piped").stderr("piped").spawn();
  await sleep(200); // give the inner command time to start
  const start = Date.now();
  child.kill();
  await assertRejects(() => child, ShellError, "Aborted");
  assert(Date.now() - start < 5_000, "should have been killed quickly");
});

Deno.test("command builder interpolation - inner command's own signal only kills the inner command", async () => {
  const controller = new KillController();
  const inner = $`sleep 100`.signal(controller.signal);
  const child = $`echo ${inner}`.stdout("piped").stderr("piped").spawn();
  await sleep(200); // give the inner command time to start
  const start = Date.now();
  controller.kill();
  // the outer command fails from the inner abort, but is not itself aborted
  await assertRejects(() => child, ShellError, "Exited with code: 124");
  assert(Date.now() - start < 5_000, "should have been killed quickly");
});

Deno.test("command builder interpolation - printCommand shows the inner command text", async () => {
  const logs: string[] = [];
  const inner = $`echo 1`;
  const outer = $`echo ${inner}`.printCommand();
  outer.setPrintCommandLogger((...args) => logs.push(args.join(" ")));
  assertEquals(await outer.text(), "1");
  assertEquals(logs, ["echo $(echo 1)"]);
});

Deno.test("command builder interpolation - printCommand shows the inner command text in an input redirect", async () => {
  const logs: string[] = [];
  const inner = $`echo 1`;
  // the interpolated command executes as `cat <&3` (its output wired to fd 3),
  // but the printed text should render the readable form instead
  const outer = $`cat < ${inner}`.printCommand();
  outer.setPrintCommandLogger((...args) => logs.push(args.join(" ")));
  assertEquals(await outer.text(), "1");
  assertEquals(logs, ["cat < $(echo 1)"]);
});

Deno.test("command builder interpolation - printCommand recurses into a nested input redirect", async () => {
  const logs: string[] = [];
  // the inner command itself interpolates a command into an input redirect
  const outer = $`cat < ${$`cat < ${$`echo 1`}`}`.printCommand();
  outer.setPrintCommandLogger((...args) => logs.push(args.join(" ")));
  assertEquals(await outer.text(), "1");
  assertEquals(logs, ["cat < $(cat < $(echo 1))"]);
});

Deno.test("command builder interpolation - printCommand leaves a non-builder stream redirect as its fd", async () => {
  const logs: string[] = [];
  // a plain ReadableStream has no command to show, so it must keep its fd form
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("hi"));
      controller.close();
    },
  });
  const outer = $`cat < ${stream}`.printCommand();
  outer.setPrintCommandLogger((...args) => logs.push(args.join(" ")));
  assertEquals(await outer.text(), "hi");
  assertEquals(logs, ["cat <&3"]);
});

Deno.test("command builder interpolation - printCommand doesn't cross-label an arg-ref's fd with a redirect at the same fd", async () => {
  const logs: string[] = [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("S"));
      controller.close();
    },
  });
  // the arg-ref (`cat < ${stream}`) reads a non-builder stream that stays as
  // `<&3`, while the outer redirect builder (`echo R`) also lands on fd 3 since
  // fd numbering restarts per level — the two must not be conflated
  const outer = $`echo ${$`cat < ${stream}`} < ${$`echo R`}`.printCommand();
  outer.setPrintCommandLogger((...args) => logs.push(args.join(" ")));
  await outer.then(() => {}, () => {});
  assertEquals(logs, ["echo $(cat <&3) < $(echo R)"]);
});

Deno.test("command builder interpolation - printCommand keeps redirect fds distinct across a multi-redirect (latent)", async () => {
  // multiple redirects on one command aren't supported yet (they throw at
  // spawn), so only the pre-spawn printCommand log is exercised here. this
  // pins the display so a future multi-redirect feature can't silently ship
  // the cross-fd corruption: the arg-ref's inner non-builder streams stay as
  // `<&3 <&4` and the outer redirect at fd 4 shows `$(echo Z)`.
  const logs: string[] = [];
  const makeStream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  const outer = $`cat < ${$`cat < ${makeStream("1")} < ${makeStream("2")}`} < ${$`echo Z`}`.printCommand();
  outer.setPrintCommandLogger((...args) => logs.push(args.join(" ")));
  // swallow the "Multiple redirects are currently not supported" spawn error;
  // the printCommand log has already fired synchronously before it
  await outer.then(() => {}, () => {});
  assertEquals(logs, ["cat < $(cat <&3 <&4) < $(echo Z)"]);
});

Deno.test("command builder interpolation - parse errors show the inner command text instead of a sentinel", async () => {
  const error = await $`echo ~${$`echo 1`}`.then(() => undefined, (err) => err);
  const text = typeof error === "string" ? error : String(error?.message ?? error);
  assertStringIncludes(text, "~$(echo 1)");
  assertEquals(text.includes("\0"), false);
});

Deno.test("command builder interpolation - values cannot contain a NUL character", () => {
  // NUL delimits the sentinel that resolves an interpolated command, so a
  // value containing one must never reach the command text—otherwise a value
  // shaped like a sentinel would be resolved as an interpolated command
  assertThrows(
    () => $`echo ${"a\0b"}`,
    Error,
    "Provided value cannot contain the NUL character",
  );
  assertThrows(
    () => $`echo ${$.rawArg("a\0b")}`,
    Error,
    "Provided value cannot contain the NUL character",
  );
  assertThrows(
    () => $`echo a\0b`,
    Error,
    "Command text cannot contain the NUL character",
  );
  assertThrows(
    () => new CommandBuilder().command("echo a\0b"),
    TypeError,
    "Command text cannot contain the NUL character",
  );
});

Deno.test("command builder interpolation - command text cannot have an invalid escape sequence", async () => {
  // an invalid escape sequence leaves that part of the cooked template
  // undefined, which otherwise fails with an internal error that points at the
  // NUL check rather than at the backslash the user wrote
  const message = (rawSegment: string) =>
    `Command text contains an invalid JavaScript escape sequence in \`${rawSegment}\`. `
    + "Escape each backslash in it to use them literally (ex. `\\\\unicode`), or "
    + "interpolate the value instead (ex. a path via the `$.path(...)` API).";
  assertThrows(() => $`echo \unicode ${1}`, TypeError, message("echo \\unicode "));
  assertThrows(() => $`echo \unicode`, TypeError, message("echo \\unicode"));
  assertThrows(() => $.raw`echo \unicode`, TypeError, message("echo \\unicode"));
  // the error quotes the offending segment, not the whole command
  assertThrows(() => $`echo ${1} \unicode`, TypeError, message(" \\unicode"));
  // a Windows path is the common trigger: only `\u` and `\x` fail to cook here,
  // but the whole segment is quoted because escaping just those two leaves the
  // others (ex. `\t`) silently cooking to something else
  assertThrows(
    () => $`cp C:\temp\users\x\file.txt D:\out`,
    TypeError,
    message("cp C:\\temp\\users\\x\\file.txt D:\\out"),
  );
  // the shell emits a literal backslash for the escaped backslash the error
  // suggests, so the advice actually resolves to what the user wrote
  assertEquals(buildCommandText`echo \\unicode`, "echo \\unicode");
  assertEquals(await $`echo \\unicode`.text(), "\\unicode");
});

Deno.test("command builder interpolation - quoted redirect operator is not a redirect", async () => {
  let ranCount = 0;
  const inner = $`echo hi`.beforeCommandSync((builder) => {
    ranCount++;
    return builder;
  });
  assertEquals(await $`echo 'x < ${inner} y'`.text(), "x < hi y");
  assertEquals(await $`echo "x > ${inner} y"`.text(), "x > hi y");
  assertEquals(ranCount, 2);
});

Deno.test("command builder interpolation - detects an unquoted trailing redirect operator", async () => {
  // a string is never valid in an output redirect, so the error is the
  // cheapest way to observe that the trailing `>` was seen as a redirect
  const outputRedirectError = "Cannot provide strings to output redirects";
  assertThrows(() => $`echo 1 > ${"file"}`, TypeError, outputRedirectError);
  assertThrows(() => $`echo 1 >${"file"}`, TypeError, outputRedirectError);
  assertThrows(() => $`echo 1 >> ${"file"}`, TypeError, outputRedirectError);
  assertThrows(() => $`echo 1 2> ${"file"}`, TypeError, outputRedirectError);
  // a quote that opens and closes leaves the following operator unquoted
  assertThrows(() => $`echo '' > ${"file"}`, TypeError, outputRedirectError);
  // a string in an input redirect becomes the command's stdin
  assertEquals(await $`cat < ${"hi"}`.text(), "hi");
  assertEquals(await $`cat <${"hi"}`.text(), "hi");
  assertEquals(await $`echo '' < ${"hi"}`.text(), "");
  // any whitespace may separate the operator from the expression, including
  // the newline of a multi-line command and non-ascii whitespace
  assertEquals(
    await $`cat <
      ${"hi"}`.text(),
    "hi",
  );
  assertEquals(await $`cat <\t\v\f\r ${"hi"}`.text(), "hi");
  assertEquals(await $`cat <\u00a0${"hi"}`.text(), "hi");
  // an expression that isn't preceded by an operator is an argument
  assertEquals(await $`echo "a" ${"b"}`.text(), "a b");
});

Deno.test("command builder interpolation - quoted or escaped redirect operator is not a redirect", async () => {
  assertEquals(await $`echo 'a < ${"b"}'`.text(), "a < b");
  assertEquals(await $`echo 'a <${"b"}'`.text(), "a <b");
  assertEquals(await $`echo "a > ${"b"}"`.text(), "a > b");
  // a backslash escapes the operator outside of quotes
  assertEquals(buildCommandText`echo \\< ${"b"}`, "echo \\< b");
  assertEquals(buildCommandText`echo 1 \\> ${"file"}`, "echo 1 \\> file");
  // ...even when the operator arrives in a later expression than its backslash
  assertEquals(buildCommandText`echo \\${$.rawArg("<")} ${"b"}`, "echo \\< b");
  // ...and within double quotes, where it must not end the quoting early
  assertEquals(await $`echo "a \\" > ${"b"}"`.text(), 'a " > b');
  // ...but not within single quotes, where the quoting ends at the next `'`
  assertThrows(
    () => $`echo 'a\\' > ${"file"}`,
    TypeError,
    "Cannot provide strings to output redirects",
  );
});

Deno.test("command builder interpolation - redirect detection survives previous expressions", async () => {
  // an escaped argument's quoting is balanced, so a later operator is still
  // detected (`it's` escapes to `'it'"'"'s'`)
  assertThrows(
    () => $`echo ${"it's"} > ${"file"}`,
    TypeError,
    "Cannot provide strings to output redirects",
  );
  assertEquals(await $`echo ${"it's"} < ${"hi"}`.text(), "it's");
  // a redirect is rewritten to the stream's fd (ex. `cat <&3`), which the
  // next expression must not see as part of that redirect
  assertEquals(buildCommandText`echo x < ${"a"} ${"y"}`, "echo x <&3 y");
  assertEquals(buildCommandText`cat < ${"a"} < ${"b"}`, "cat <&3 <&4");
});

Deno.test("command builder interpolation - building a command with many large expressions is linear", () => {
  // the text accumulated so far used to be rescanned for a trailing redirect
  // operator once per expression, which made building a command quadratic in
  // its total size. This is a smoke test against that implementation, which
  // takes over 20x longer here: the budget is loose enough for a slow machine
  // and so won't notice a smaller regression. `src/command.test.ts` is what
  // actually pins the scanning to the newly appended text.
  const exprCount = 40;
  const big = "a".repeat(500_000);
  const parts = ["echo ", ...Array.from({ length: exprCount }, () => " ")];
  const strings: TemplateStringsArray = Object.assign(parts, { raw: parts });
  const exprs = Array.from({ length: exprCount }, () => big);
  const start = performance.now();
  $(strings, ...exprs);
  const duration = performance.now() - start;
  assert(duration < 2_500, `Took too long to build the command (${duration.toFixed(0)}ms).`);
});

Deno.test("command builder interpolation - input redirect failure fails the outer command", async () => {
  const result = await $`cat < ${$`exit 5`}`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 5);
  assertStringIncludes(result.stderr, "failed evaluating interpolated command `exit 5`. Exited with code: 5");
});

Deno.test("command builder interpolation - input redirect status is ignored when not read to the end", async () => {
  // the reading command never reads, so the interpolated command is cut
  // short like the left side of a pipe and its status doesn't surface
  const result = await $`echo hi < ${$`exit 5`}`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 0);
  assertEquals(result.stdout, "hi\n");
});

Deno.test("command builder interpolation - input redirect stderr goes to the outer command's stderr", async () => {
  const inner = $`deno eval -q 'console.error("inner-err"); console.log("out");'`;
  const result = await $`cat < ${inner}`.stdout("piped").stderr("piped");
  assertEquals(result.stdout, "out\n");
  assertEquals(result.stderr, "inner-err\n");
});

Deno.test("command builder interpolation - input redirect respects an explicitly configured stderr", async () => {
  const inner = $`deno eval -q 'console.error("inner-err"); console.log("out");'`.stderr("null");
  const result = await $`cat < ${inner}`.stdout("piped").stderr("piped");
  assertEquals(result.stdout, "out\n");
  assertEquals(result.stderr, "");
});

Deno.test("command builder interpolation - input redirect builder without a command errors instead of hanging", async () => {
  const result = await $`cat < ${new CommandBuilder()}`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "A command must be set");
});

Deno.test("command builder interpolation - input redirect resolves async beforeCommand hooks", async () => {
  const inner = $`printenv INNER`.beforeCommand(async (builder) => {
    await Promise.resolve();
    return builder.env("INNER", "from-hook");
  });
  assertEquals(await $`cat < ${inner}`.text(), "from-hook");
});

Deno.test("command builder interpolation - input redirect command is killed when the outer command throws", async () => {
  await withTempDir(async (tempDir) => {
    const markerPath = tempDir.join("marker.txt");
    const inner = $`sleep 1 && echo ran > ${markerPath}`;
    // the tilde fails to expand with no home directory env var set, which
    // throws out of the outer command after the redirect was resolved
    await assertRejects(() => $`cat ~ < ${inner}`.clearEnv().noThrow().text());
    await sleep(1_500);
    assertEquals(markerPath.existsSync(), false, "the inner command should have been killed");
  });
});

Deno.test("command builder interpolation - input redirect stdout that can't be streamed doesn't leave the child unobserved", async () => {
  const unhandled: unknown[] = [];
  // `process` instead of an "unhandledrejection" event listener because this
  // file also runs on Node, which has no `globalThis.addEventListener`
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    // captureCombined leaves no separate stdout to stream, so acquiring the
    // stream fails after the inner command already spawned
    const result = await $`cat < ${$`exit 5`.captureCombined()}`.noThrow().stdout("piped").stderr("piped");
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, "failed evaluating interpolated command `exit 5`. No pipe available");
    await sleep(100);
    assertEquals(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

Deno.test("command builder interpolation - input redirect stdout that can't be streamed kills the spawned child", async () => {
  const inner = $`deno eval -q 'await new Promise(resolve => setTimeout(resolve, 30_000));'`.captureCombined();
  const start = Date.now();
  const result = await $`cat < ${inner}`.noThrow().stdout("piped").stderr("piped");
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "No pipe available");
  assert(Date.now() - start < 10_000, "should not have waited for the inner command");
  // give the killed child a moment so the op sanitizer catches it being left running
  await sleep(500);
});

Deno.test("type error null", async () => {
  await assertRejects(
    async () => {
      // @ts-expect-error promise is not supported here
      return await $`echo ${null}`;
    },
    Error,
    "Failed resolving expression in command. Expression was null or undefined.",
  );
});

Deno.test("type error Promise", async () => {
  await assertRejects(
    async () => {
      const promise = Promise.resolve("");
      // @ts-expect-error promise is not supported here
      return await $`echo ${promise}`;
    },
    Error,
    "Failed resolving expression in command. Provided object was a Promise. Please await it before providing it.",
  );
});

Deno.test("which matches the shell which command", async () => {
  {
    const whichFnOutput = await which("deno", whichRealEnv);
    const whichShellOutput = await $`which deno`.text();
    if (process.platform === "win32") {
      // windows is case insensitive
      assertEquals(whichFnOutput?.toLowerCase(), whichShellOutput.toLowerCase());
    } else {
      assertEquals(whichFnOutput, whichShellOutput);
    }
  }
  // arg not found
  {
    const whichShellOutput = await $`which non-existent-command-that-not-exists`
      .noThrow()
      .stderr("piped")
      .stdout("piped");
    assertEquals(whichShellOutput.stderr, "");
    assertEquals(whichShellOutput.stdout, "");
    assertEquals(whichShellOutput.code, 1);
  }
  // invalid args
  {
    const whichShellOutput = await $`which deno test`
      .noThrow()
      .stderr("piped")
      .stdout("piped");
    assertEquals(whichShellOutput.stderr, "which: unsupported too many arguments\n");
    assertEquals(whichShellOutput.stdout, "");
    assertEquals(whichShellOutput.code, 2);
  }
  // invalid arg kind
  {
    const whichShellOutput = await $`which -h`
      .noThrow()
      .stderr("piped")
      .stdout("piped");
    assertEquals(whichShellOutput.stderr, "which: unsupported flag: -h\n");
    assertEquals(whichShellOutput.stdout, "");
    assertEquals(whichShellOutput.code, 2);
  }
});

Deno.test("expect error undefined", async () => {
  await assertRejects(async () => {
    // @ts-expect-error undefined not assignable
    await $`echo ${undefined}`;
  });
  await assertRejects(async () => {
    // @ts-expect-error null not assignable
    await $`echo ${null}`;
  });
});

Deno.test("resolve command by path", async () => {
  const denoPath = await which("deno", whichRealEnv);
  if (denoPath == null) throw new Error("deno binary not found on PATH");
  const version = await $`${denoPath} --version`.text();
  assert(typeof version === "string");
});

Deno.test("windows cmd file", { ignore: process.platform !== "win32" }, async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("script.cmd").writeSync("@echo off\ndeno %*\n");
    const result = await $`./script.cmd eval "console.log(1); console.log(2)"`.lines("combined");
    assertEquals(result, ["1", "2"]);
  });
});

Deno.test("windows cmd file with a space in its path", { ignore: process.platform !== "win32" }, async () => {
  await withTempDir(async (tempDir) => {
    // reproduces https://github.com/dsherret/dax/issues/403 — cmd.exe would
    // otherwise split the path at the space (ex. `C:\Program Files\...`)
    const dir = tempDir.join("with space");
    dir.mkdirSync();
    dir.join("script.cmd").writeSync("@echo off\ndeno %*\n");
    const path = dir.join("script.cmd").toString();
    const result = await $`${path} eval "console.log(1); console.log(2)"`.lines("combined");
    assertEquals(result, ["1", "2"]);
  });
});

Deno.test("windows cmd file resolved from a relative forward-slash PATH entry", {
  ignore: process.platform !== "win32",
}, async () => {
  await withTempDir(async (tempDir) => {
    // reproduces https://github.com/dsherret/dax/issues/405 — a relative PATH
    // entry with forward slashes (ex. `./node_modules/.bin`) resolves the
    // command to a forward-slash path that cmd.exe would parse with `.` as the
    // command
    const binDir = tempDir.join("node_modules/.bin");
    binDir.mkdirSync({ recursive: true });
    binDir.join("script.cmd").writeSync("@echo off\ndeno %*\n");
    const result = await $`script eval "console.log(1); console.log(2)"`
      .cwd(tempDir.toString())
      .env({ PATH: `./node_modules/.bin;${process.env.PATH}` })
      .lines("combined");
    assertEquals(result, ["1", "2"]);
  });
});

Deno.test("windows cmd file with a space in its path", { ignore: process.platform !== "win32" }, async () => {
  await withTempDir(async (tempDir) => {
    // reproduces https://github.com/dsherret/dax/issues/403 — cmd.exe would
    // otherwise split the path at the space (ex. `C:\Program Files\...`)
    const dir = tempDir.join("with space");
    dir.mkdirSync();
    dir.join("script.cmd").writeSync("@echo off\ndeno %*\n");
    const path = dir.join("script.cmd").toString();
    const result = await $`${path} eval "console.log(1); console.log(2)"`.lines("combined");
    assertEquals(result, ["1", "2"]);
  });
});

Deno.test("negation chaining", async () => {
  await assertEquals(await $`! false && echo 1`.text(), "1");
  await assertRejects(
    () => $`! echo hello && ! echo 1`.text(),
    Error,
    "Exited with code: 1",
  );
});

Deno.test("gets exit code", async () => {
  assertEquals(await $`exit 0`.code(), 0);
  assertEquals(await $`exit 1`.code(), 1);
  assertEquals(await $`exit 123`.code(), 123);
});

// shell options tests
Deno.test("shopt command", async () => {
  // query all options
  const result = await $`shopt`.noThrow().captureCombined(true);
  assertEquals(result.code, 0);
  assert(result.combined.includes("failglob\toff"));
  assert(result.combined.includes("globstar\ton"));
  assert(result.combined.includes("nullglob\toff"));

  // set nullglob
  const result2 = await $`shopt -s nullglob && shopt nullglob`.noThrow().captureCombined(true);
  assertEquals(result2.code, 0);
  assertEquals(result2.combined.trim(), "nullglob\ton");

  // set failglob
  const result3 = await $`shopt -s failglob && shopt failglob`.noThrow().captureCombined(true);
  assertEquals(result3.code, 0);
  assertEquals(result3.combined.trim(), "failglob\ton");

  // can set and unset different options with separate commands
  const result4 = await $`shopt -s failglob && shopt -s nullglob && shopt nullglob && shopt failglob`.noThrow()
    .captureCombined(true);
  assertEquals(result4.code, 0);
  assert(result4.combined.includes("nullglob\ton"));
  assert(result4.combined.includes("failglob\ton"));

  // error: invalid option name
  const result5 = await $`shopt -s invalid`.noThrow().captureCombined(true);
  assert(result5.combined.includes("invalid shell option name"));
  assertEquals(result5.code, 1);
});

Deno.test("set command", async () => {
  // enable pipefail
  const result = await $`set -o pipefail && false | echo test`.noThrow().captureCombined(true);
  assertEquals(result.combined, "test\n");
  assertEquals(result.code, 1); // false's exit code

  // disable pipefail (default)
  const result2 = await $`false | echo test`.noThrow().captureCombined(true);
  assertEquals(result2.code, 0); // echo's exit code
  assertEquals(result2.combined, "test\n");

  // disable pipefail with +o
  const result3 = await $`set -o pipefail && set +o pipefail && false | echo test`.noThrow().captureCombined(true);
  assertEquals(result3.code, 0); // echo's exit code (pipefail disabled)
  assertEquals(result3.combined, "test\n");

  // set -o (no option) - lists options
  const result4 = await $`set -o`.captureCombined(true);
  assertEquals(result4.code, 0);
  assertEquals(result4.combined.trim(), "errexit\toff\npipefail\toff");

  // set -o after enabling pipefail shows on
  const result5 = await $`set -o pipefail && set -o`.captureCombined(true);
  assertEquals(result5.code, 0);
  assertEquals(result5.combined.trim(), "errexit\toff\npipefail\ton");

  // set +o (no option) - outputs commands to recreate settings
  const result6 = await $`set +o`.captureCombined(true);
  assertEquals(result6.code, 0);
  assertEquals(result6.combined.trim(), "set +o errexit\nset +o pipefail");

  // set +o after enabling pipefail
  const result7 = await $`set -o pipefail && set +o`.captureCombined(true);
  assertEquals(result7.code, 0);
  assertEquals(result7.combined.trim(), "set +o errexit\nset -o pipefail");

  // error: unknown option
  const result8 = await $`set -o invalid`.noThrow().captureCombined(true);
  assertEquals(result8.code, 1);
  assert(result8.combined.includes("unknown option"));

  // error: invalid argument
  const result9 = await $`set --invalid`.noThrow().captureCombined(true);
  assertEquals(result9.code, 1);
  assert(result9.combined.includes("invalid option"));

  // multiple options in sequence
  const result10 = await $`set -o pipefail -o pipefail && false | echo test`.noThrow().captureCombined(true);
  assertEquals(result10.code, 1);
});

Deno.test("pipefail option via CommandBuilder", async () => {
  // with pipefail: returns first non-zero exit code
  const code1 = await $`false | echo test`.pipefail().noThrow().code();
  assertEquals(code1, 1);

  // without pipefail: returns last command's exit code
  const code2 = await $`false | echo test`.noThrow().code();
  assertEquals(code2, 0);
});

Deno.test("nullglob option", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");

    // with nullglob: non-matching glob expands to nothing
    const output = await $`shopt -s nullglob && echo *.nonexistent`.text();
    assertEquals(output, "");

    // CommandBuilder API
    const output2 = await $`echo *.nonexistent`.nullglob().text();
    assertEquals(output2, "");
  });
});

Deno.test("failglob option", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("test.txt").writeSync("test\n");

    // without failglob (default): non-matching glob passes through literally
    const output = await $`echo *.nonexistent`.text();
    assertEquals(output, "*.nonexistent");

    // with failglob: non-matching glob causes error
    const result = await $`shopt -s failglob && echo *.nonexistent`.noThrow().captureCombined(true);
    assertEquals(result.code, 1);
    assert(result.combined.includes("glob: no matches found"));

    // CommandBuilder API
    const result2 = await $`echo *.nonexistent`.failglob().noThrow().captureCombined(true);
    assertEquals(result2.code, 1);
    assert(result2.combined.includes("glob: no matches found"));
  });
});

Deno.test("questionGlob option", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("abc").writeSync("abc\n");
    tempDir.join("axc").writeSync("axc\n");

    // without questionGlob (default): ? is literal
    const output = await $`echo a?c`.text();
    assertEquals(output, "a?c");

    // with questionGlob: ? matches any single character
    const output2 = await $`echo a?c`.questionGlob().text();
    assert(output2.includes("abc"));
    assert(output2.includes("axc"));

    // ? should still be literal in quoted strings even with questionGlob
    const output3 = await $`echo "a?c"`.questionGlob().text();
    assertEquals(output3, "a?c");

    // ? works alongside * globs when questionGlob is off (? is escaped)
    const output4 = await $`echo *?c`.text();
    assertEquals(output4, "*?c");

    // ? works alongside * globs when questionGlob is on
    const output5 = await $`echo *?c`.questionGlob().text();
    assert(output5.includes("abc"));
    assert(output5.includes("axc"));

    // not available via shopt
    const result = await $`shopt -s questionGlob`.noThrow().captureCombined(true);
    assertEquals(result.code, 1);
    assert(result.combined.includes("invalid shell option name"));
  });
});

Deno.test("globstar option", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("sub/deep").mkdirSync({ recursive: true });
    tempDir.join("sub/deep/file.txt").writeSync("deep\n");
    tempDir.join("sub/file.txt").writeSync("sub\n");
    tempDir.join("file.txt").writeSync("root\n");

    // with globstar (default): ** matches recursively
    const output = await $`cat **/*.txt`.captureCombined(true);
    // order depends on filesystem, so check for all entries
    assert(output.combined.includes("root"));
    assert(output.combined.includes("sub"));
    assert(output.combined.includes("deep"));

    // without globstar: ** is treated as * (only matches one level)
    const output2 = await $`shopt -u globstar && cat **/*.txt`.captureCombined(true);
    assertEquals(output2.combined, "sub\n");

    // CommandBuilder API
    const output3 = await $`cat **/*.txt`.globstar(false).captureCombined(true);
    assertEquals(output3.combined, "sub\n");
  });
});

Deno.test("beforeCommand: async return survives thenable unwrapping", async () => {
  // returning the builder from an async callback should NOT spawn it via
  // thenable-unwrapping; both env vars should reach the spawned command
  const result = await $`echo $AUTH_TOKEN-$EXTRA`
    .beforeCommand(async (builder) => {
      await new Promise((r) => setTimeout(r, 0));
      return builder.env("AUTH_TOKEN", "Bearer-xyz");
    })
    .beforeCommand((builder) => builder.env("EXTRA", "second"))
    .text();
  assertEquals(result, "Bearer-xyz-second");
});

Deno.test("beforeCommand: chained method calls survive the proxy", async () => {
  // `.env(...).env(...).env(...)` — every intermediate builder must remain
  // non-thenable so the final return doesn't get unwrapped
  const result = await $`echo $A-$B-$C`
    .beforeCommand(async (builder) => {
      await new Promise((r) => setTimeout(r, 0));
      return builder.env("A", "1").env("B", "2").env("C", "3");
    })
    .text();
  assertEquals(result, "1-2-3");
});

Deno.test("beforeCommand: no-op when nothing returned", async () => {
  const result = await $`echo hello`
    .stdout("piped")
    .beforeCommand(() => {});
  assertEquals(result.stdout, "hello\n");
});

Deno.test("beforeCommand: .spawn() throws when hooks are registered", () => {
  const builder = $`echo hi`.beforeCommand(() => {});
  assertThrows(
    () => builder.spawn(),
    Error,
    "beforeCommand",
  );
});

Deno.test("beforeCommandSync: works with .spawn()", async () => {
  const child = $`echo $A-$B`
    .stdout("piped")
    .beforeCommandSync((builder) => builder.env("A", "1"))
    .beforeCommandSync((builder) => builder.env("B", "2"))
    .spawn();
  const result = await child;
  assertEquals(result.stdout, "1-2\n");
});

Deno.test("beforeCommandSync: works on the await path too", async () => {
  const result = await $`echo $X`
    .beforeCommandSync((builder) => builder.env("X", "sync-value"))
    .text();
  assertEquals(result, "sync-value");
});

Deno.test("beforeCommandSync: runs before async hooks on the await path", async () => {
  // sync hook sets BASE; async hook reads/extends it via env composition
  const result = await $`echo $TAG`
    .beforeCommandSync((builder) => builder.env("TAG", "sync"))
    .beforeCommand(async (builder) => {
      await new Promise((r) => setTimeout(r, 0));
      return builder.env("TAG", "sync-then-async");
    })
    .text();
  assertEquals(result, "sync-then-async");
});

Deno.test("beforeCommandSync: a hook that returns nothing is a no-op", async () => {
  const result = await $`echo hello`.beforeCommandSync(() => {}).text();
  assertEquals(result, "hello");
});

Deno.test("errorTail: surfaces captured stderr in the thrown error", async () => {
  // stderr goes to "null" so the test output stays clean; the errorTail
  // tap captures the bytes regardless of where the stream is sent.
  await assertRejects(
    async () => {
      await $`deno eval 'console.error("boom: missing config"); Deno.exit(1);'`
        .stderr("null")
        .errorTail();
    },
    ShellError,
    "boom: missing config",
  );
});

Deno.test("errorTail: ShellError exposes structured properties", async () => {
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.log("stdout-data"); console.error("stderr-data"); Deno.exit(42);'`
        .stdout("null")
        .stderr("null")
        .errorTail();
    },
    ShellError,
  );
  assertEquals(err.exitCode, 42);
  assertEquals(err.timedOut, false);
  assertEquals(err.aborted, false);
  assertStringIncludes(err.stderr, "stderr-data");
  assertStringIncludes(err.stdout, "stdout-data");
  assert(err instanceof ShellError);
  assert(err instanceof Error);
});

Deno.test("errorTail: includes both stdout and stderr when both have output", async () => {
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.log("stdout-line"); console.error("stderr-line"); Deno.exit(1);'`
        .stdout("null")
        .stderr("null")
        .errorTail();
    },
    ShellError,
  );
  assertStringIncludes(err.message, "stderr:\nstderr-line");
  assertStringIncludes(err.message, "stdout:\nstdout-line");
});

Deno.test("errorTail: omits stream labels when only one stream produced output", async () => {
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.error("only stderr"); Deno.exit(1);'`
        .stderr("null")
        .errorTail();
    },
    ShellError,
  );
  // single stream → no "stderr:" label, just the bytes after the message
  assert(!err.message.includes("stderr:"));
  assertStringIncludes(err.message, "only stderr");
});

Deno.test("errorTail: { stdout: false } disables stdout capture", async () => {
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.log("stdout-line"); console.error("stderr-line"); Deno.exit(1);'`
        .stdout("null")
        .stderr("null")
        .errorTail({ stdout: false });
    },
    ShellError,
  );
  assertStringIncludes(err.message, "stderr-line");
  assert(!err.message.includes("stdout-line"));
});

Deno.test("errorTail: caps captured output to maxBytes (oldest dropped)", async () => {
  // produce ~300 bytes on stderr, then cap to 32 — only the trailing bytes
  // should make it into the error message
  const err = await assertRejects(
    async () => {
      await $`deno eval 'for (let i = 0; i < 30; i++) console.error("line-" + i.toString().padStart(2, "0")); Deno.exit(1);'`
        .stderr("null")
        .errorTail({ maxBytes: 32 });
    },
    ShellError,
  );
  // last lines should be present
  assertStringIncludes(err.message, "line-29");
  // earliest lines should be dropped
  assert(!err.message.includes("line-00"));
});

Deno.test("errorTail: does not modify the error on success", async () => {
  // success path discards the captured buffer entirely — the result resolves
  // normally and `.errorTail()` is a no-op for non-failing commands.
  const result = await $`deno eval 'console.error("noisy but ok");'`
    .stderr("null")
    .errorTail()
    .noThrow();
  assertEquals(result.code, 0);
});

Deno.test("errorTail: noThrow swallows the failure, no error is thrown", async () => {
  // when noThrow is set, we never enter the error path, so the captured
  // bytes are simply dropped — no error means nowhere to surface them.
  const result = await $`deno eval 'console.error("ignored"); Deno.exit(2);'`
    .stderr("null")
    .errorTail()
    .noThrow();
  assertEquals(result.code, 2);
});

Deno.test("errorTail: captures bytes flowing through a piped (CommandBuilder-as-stdin) producer", async () => {
  // models the issue #172 scenario at the producer level: when a command's
  // stdout feeds another command, errorTail on the producer must still
  // tap the bytes flowing through the pipe. drain the readable inside the
  // assertRejects body so the producer's rejection is the one observed
  // (cat's promise would reflect cat's exit, not the producer's).
  await assertRejects(
    async () => {
      const child = $`deno eval 'console.log("piped-payload"); Deno.exit(1);'`
        .errorTail()
        .stdout("piped")
        .spawn();
      const reader = child.stdout().getReader();
      // deno-lint-ignore no-empty
      while (!(await reader.read()).done) {}
      await child;
    },
    ShellError,
    "piped-payload",
  );
});

Deno.test("errorTail: works when stdout is sent to a WritableStream", async () => {
  const sink = new Buffer();
  await assertRejects(
    async () => {
      await $`deno eval 'console.log("captured-line"); Deno.exit(1);'`
        .stdout(toWritableStream(sink))
        .stderr("null")
        .errorTail();
    },
    ShellError,
    "captured-line",
  );
  // sanity: the bytes still reach the WritableStream — the tap is a mirror,
  // not a redirect.
  assertEquals(new TextDecoder().decode(sink.bytes()), "captured-line\n");
});

Deno.test("errorTail: skips capture for inherit streams (user already saw the bytes)", async () => {
  // when the failing command's output went to the terminal, the bytes are
  // already in the user's scrollback — duplicating them in the error
  // message would just be noise, so errorTail is a no-op for inherit
  // streams. stderr is "inherit" here so its bytes must NOT show up in
  // the error message; stdout is "null" so it's captured normally.
  // (the inherit-stderr-line below will appear in test output as a
  // side effect — that's the inherit behavior we're verifying.)
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.log("stdout-line"); console.error("inherit-stderr-line"); Deno.exit(1);'`
        .stdout("null")
        .stderr("inherit")
        .errorTail();
    },
    ShellError,
  );
  assertStringIncludes(err.message, "stdout-line");
  assert(!err.message.includes("inherit-stderr-line"));
});

Deno.test("errorTail: explicit false disables a previously enabled capture", async () => {
  // builder is immutable: each call returns a new builder, so chaining
  // .errorTail().errorTail(false) should leave capture off.
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.error("should-not-appear"); Deno.exit(1);'`
        .stderr("null")
        .errorTail()
        .errorTail(false);
    },
    ShellError,
  );
  assert(!err.message.includes("should-not-appear"));
});

Deno.test("errorTail: with stdout piped, surfaces the bytes in the error exactly once", async () => {
  // when stdout is "piped" (captured into the result buffer), errorTail
  // also captures it. callers of .text() etc. don't use errorTail so this
  // is fine — but verify the bytes show up for users who go
  // .stderr("piped") + .errorTail() to grab both in one shot, and that
  // they appear exactly once (no double-inclusion from overlapping taps).
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.log("stdout-bytes"); Deno.exit(1);'`
        .stdout("piped")
        .errorTail({ stdout: true, stderr: false });
    },
    ShellError,
    "stdout-bytes",
  );
  assertStringIncludes(err.message, "Exited with code: 1");
  assertEquals(err.message.match(/stdout-bytes/g)?.length, 1);
});

Deno.test("errorTail: combined interleaves stdout and stderr into a single buffer", async () => {
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.log("out1"); console.error("err1"); console.log("out2"); Deno.exit(1);'`
        .stdout("null")
        .stderr("null")
        .errorTail({ combined: true });
    },
    ShellError,
  );
  // combined mode: no stream labels, just interleaved output
  assert(!err.message.includes("stdout:"));
  assert(!err.message.includes("stderr:"));
  assertStringIncludes(err.message, "out1");
  assertStringIncludes(err.message, "err1");
  assertStringIncludes(err.message, "out2");
});

Deno.test("errorTail: combined with only one stream enabled captures just that stream", async () => {
  const err = await assertRejects(
    async () => {
      await $`deno eval 'console.log("out-only"); console.error("err-only"); Deno.exit(1);'`
        .stdout("null")
        .stderr("null")
        .errorTail({ combined: true, stdout: false });
    },
    ShellError,
  );
  assertStringIncludes(err.message, "err-only");
  assert(!err.message.includes("out-only"));
});

Deno.test("processTracker: tracks a spawned process until it exits", async () => {
  const tracker = new ProcessTracker();
  const events: ProcessTrackerEvent[] = [];
  const firstSpawn = Promise.withResolvers<TrackedProcess>();
  tracker.addListener((event) => {
    events.push(event);
    if (event.kind === "spawned") {
      firstSpawn.resolve(event.process);
    }
  });
  assertEquals(tracker.processes.length, 0);
  const child = $`deno eval 'await new Promise((resolve) => setTimeout(resolve, 60_000));'`
    .processTracker(tracker)
    .noThrow()
    .spawn();
  const trackedProcess = await firstSpawn.promise;
  assert(trackedProcess.pid > 0);
  assertStringIncludes(trackedProcess.path.toLowerCase(), "deno");
  assertEquals(tracker.processes, [trackedProcess]);
  child.kill("SIGKILL");
  await child;
  assertEquals(tracker.processes.length, 0);
  assertEquals(events.map((e) => e.kind), ["spawned", "exited"]);
});

Deno.test("processTracker: tracks each process in a pipeline", async () => {
  const tracker = new ProcessTracker();
  const events: ProcessTrackerEvent[] = [];
  tracker.addListener((event) => events.push(event));
  const text =
    await $`deno eval 'console.log(1)' | deno eval 'const t = await new Response(Deno.stdin.readable).text(); console.log(t.trim())'`
      .processTracker(tracker)
      .text();
  assertEquals(text, "1");
  assertEquals(events.filter((e) => e.kind === "spawned").length, 2);
  assertEquals(events.filter((e) => e.kind === "exited").length, 2);
  assertEquals(tracker.processes.length, 0);
});

Deno.test("processTracker: built-in commands don't spawn processes", async () => {
  const tracker = new ProcessTracker();
  const events: ProcessTrackerEvent[] = [];
  tracker.addListener((event) => events.push(event));
  const text = await $`echo 1 && sleep 0.01`.processTracker(tracker).text();
  assertEquals(text, "1");
  assertEquals(events.length, 0);
});

Deno.test("processTracker: custom command handlers can register processes", async () => {
  const tracker = new ProcessTracker();
  const events: ProcessTrackerEvent[] = [];
  tracker.addListener((event) => events.push(event));
  const $local = mk$(new CommandBuilder().registerCommand("my-spawn", (context) => {
    const registration = context.registerProcess({ pid: 1234, path: "/some/exe" });
    assertEquals(tracker.processes.map((p) => p.pid), [1234]);
    registration[Symbol.dispose]();
    return { code: 0 };
  }));
  await $local`my-spawn`.processTracker(tracker);
  assertEquals(events.map((e) => e.kind), ["spawned", "exited"]);
  assertEquals(tracker.processes.length, 0);
});

Deno.test("processTracker: removeListener stops notifications", async () => {
  const tracker = new ProcessTracker();
  const events: ProcessTrackerEvent[] = [];
  const listener = (event: ProcessTrackerEvent) => events.push(event);
  tracker.addListener(listener);
  tracker.removeListener(listener);
  await $`deno eval 'console.log(1)'`.processTracker(tracker).text();
  assertEquals(events.length, 0);
});

Deno.test("stdin.read rejects asynchronously on an already-aborted signal and handles zero-length reads", async () => {
  const ac = new AbortController();
  const reason = new Error("already aborted");
  ac.abort(reason);
  // must return a rejected promise rather than throwing synchronously
  const promise = stdin.read(new Uint8Array(8), { signal: ac.signal });
  await assertRejects(() => promise, Error, "already aborted");
  assertEquals(await stdin.read(new Uint8Array(0)), 0);
});

Deno.test("stdin.read returns null without hanging after EOF", async () => {
  const isCompiledJs = import.meta.url.endsWith(".js");
  const modUrl = new URL(isCompiledJs ? "./mod.js" : "./mod.ts", import.meta.url).href;
  const script = `
    import { stdin } from ${JSON.stringify(modUrl)};
    const buf = new Uint8Array(16);
    const r1 = await stdin.read(buf);
    const r2 = await stdin.read(buf);
    console.log(JSON.stringify([r1, r2]));
  `;
  const out = isCompiledJs
    ? await $`${process.execPath} --input-type=module -e ${script}`.stdin("null").text()
    : await $`deno eval ${script}`.stdin("null").text();
  assertEquals(out, "[null,null]");
});

Deno.test("async file redirects flush set, shopt, and command-not-found output", async () => {
  await withTempDir(async (tempDir) => {
    await $`set -o > set.txt`.cwd(tempDir);
    assertStringIncludes(tempDir.join("set.txt").readTextSync(), "pipefail\toff");

    await $`shopt > shopt.txt`.cwd(tempDir);
    assertStringIncludes(tempDir.join("shopt.txt").readTextSync(), "globstar\ton");

    const res = await $`definitely_not_a_real_cmd_xyz 2> err.txt`.cwd(tempDir).noThrow();
    assertEquals(res.code, 127);
    assertStringIncludes(tempDir.join("err.txt").readTextSync(), "definitely_not_a_real_cmd_xyz: command not found");
  });
});

Deno.test(
  "O_NONBLOCK stdout and stderr pipes handle large inherit and inheritPiped output cleanly",
  {
    ignore: process.platform !== "linux"
      || typeof (process.versions as Record<string, string | undefined>)?.deno !== "string",
  },
  async () => {
    const modUrl = JSON.stringify(new URL("./mod.ts", import.meta.url).href);
    const driver = `
import fcntl, os, subprocess, sys, time

expected = b"0123456789abcdef" * 16384  # 256 KiB

def run_case(inner, target_fd=1):
    r, w = os.pipe()
    fcntl.fcntl(w, fcntl.F_SETFL, fcntl.fcntl(w, fcntl.F_GETFL) | os.O_NONBLOCK)
    kwargs = {"stdout": w, "stderr": subprocess.PIPE} if target_fd == 1 else {"stdout": subprocess.PIPE, "stderr": w}
    p = subprocess.Popen(["deno", "eval", inner], **kwargs)
    os.close(w)
    time.sleep(0.1)
    chunks = []
    while True:
        # misaligned reads to exercise partial pipe free-space boundaries
        data = os.read(r, 7777)
        if not data:
            break
        chunks.append(data)
        time.sleep(0.001)
    os.close(r)
    other_out, other_err = p.communicate(timeout=10)
    out = b"".join(chunks)
    if p.returncode != 0 or out != expected:
        diag = (other_err if target_fd == 1 else other_out) or b""
        sys.stderr.write(f"FAIL fd={target_fd} rc={p.returncode} len={len(out)} expected={len(expected)} diag={diag.decode()}\\n")
        sys.exit(1)

stdout_writer = "import sys; sys.stdout.buffer.write(b'0123456789abcdef' * 16384); sys.stdout.buffer.flush()"
stderr_writer = "import sys; sys.stderr.buffer.write(b'0123456789abcdef' * 16384); sys.stderr.buffer.flush()"
# inherit on stdout must succeed and still preserve the "inherit" CommandResult contract
run_case(f"""
import $ from ${modUrl};
const r = await $\`python3 -c {stdout_writer!r}\`;
let threwInherit = false;
try {{ void r.stdout; }} catch (e) {{ threwInherit = String(e).includes("was inherit"); }}
if (!threwInherit) throw new Error("expected stdout access to report inherit");
""", target_fd=1)
# inherit on stderr must also handle O_NONBLOCK cleanly
run_case(f"""
import $ from ${modUrl};
const r = await $\`python3 -c {stderr_writer!r}\`;
let threwInherit = false;
try {{ void r.stderr; }} catch (e) {{ threwInherit = String(e).includes("was inherit"); }}
if (!threwInherit) throw new Error("expected stderr access to report inherit");
""", target_fd=2)
# inheritPiped must deliver exact bytes without corruption or hanging
run_case(f"""
import $ from ${modUrl};
const r = await $\`python3 -c {stdout_writer!r}\`.stdout("inheritPiped");
if (r.stdoutBytes.length !== {len(expected)}) throw new Error("wrong captured length: " + r.stdoutBytes.length);
""", target_fd=1)
print("OK")
`;
    const out = await $`python3 -c ${driver}`.text();
    assertEquals(out, "OK");
  },
);

Deno.test(
  "external signal termination reports non-zero exit code instead of 0",
  { ignore: process.platform === "win32" },
  async () => {
    for (const [sig, expectedCode] of [["SIGKILL", 137], ["SIGHUP", 129]] as const) {
      const tracker = new ProcessTracker();
      tracker.addListener((event) => {
        if (event.kind === "spawned") {
          process.kill(event.process.pid, sig);
        }
      });
      const res = await $`deno eval 'await new Promise(() => {})'`.processTracker(tracker).noThrow();
      assertEquals(res.code, expectedCode);
    }
  },
);

Deno.test("cancelling child.stdout() stream does not throw on subsequent close or writes", async () => {
  const cancelled = Promise.withResolvers<void>();
  const $local = mk$(new CommandBuilder().registerCommand("late-writer", async (ctx) => {
    await ctx.stdout.writeLine("first");
    await cancelled.promise;
    // writing after cancellation must not throw on the closed stream controller
    await ctx.stdout.writeLine("after-cancel");
    return { code: 0 };
  }));
  const child = $local`late-writer`.stdout("piped").noThrow().spawn();
  const reader = child.stdout().getReader();
  const first = await reader.read();
  assert(!first.done);
  await reader.cancel();
  cancelled.resolve();
  const result = await child;
  assertEquals(result.code, 0);
});

Deno.test("pipe kills and reaps upstream command once when downstream exits early", async () => {
  const receivedSignals: Signal[] = [];
  const $local = mk$(new CommandBuilder().registerCommand("slow-producer", async (ctx) => {
    const done = Promise.withResolvers<void>();
    ctx.signal.addListener((sig) => {
      receivedSignals.push(sig);
      done.resolve();
    });
    await done.promise;
    return { code: 124 };
  }));
  const start = Date.now();
  const out = await $local`slow-producer`.pipe($`echo done`).text();
  assertEquals(out, "done");
  assert(Date.now() - start < 5000);
  assertEquals(receivedSignals, ["SIGTERM"]);
});

Deno.test("stdin(Path) closes its file descriptor when command exits without reading", async () => {
  await withTempDir(async (tempDir) => {
    const file = tempDir.join("unused.txt");
    file.writeSync("hello world");
    const out = await $`echo done`.stdin(file).text();
    assertEquals(out, "done");
  });
});

Deno.test("pipeReaderToWritable skips zero-length reads without premature EOF", async () => {
  const chunks = [
    new Uint8Array(0),
    new TextEncoder().encode("hello"),
    new Uint8Array(0),
    new TextEncoder().encode("!"),
  ];
  let i = 0;
  const reader = {
    read(p: Uint8Array): Promise<number | null> {
      if (i >= chunks.length) return Promise.resolve(null);
      const chunk = chunks[i++];
      p.set(chunk);
      return Promise.resolve(chunk.length);
    },
  };
  const out = await $`deno eval 'await Deno.stdin.readable.pipeTo(Deno.stdout.writable);'`.stdin(reader).text();
  assertEquals(out, "hello!");
});

Deno.test("chaining .signal() does not mutate caller KillSignals and replays already-aborted parents", async () => {
  const parent = new KillController();
  const child = new KillController();
  const builder = $`sleep 60`.signal(parent.signal).signal(child.signal).noThrow();
  parent.kill("SIGINT");
  // killing parent must not permanently abort the caller-owned child KillSignal
  assertEquals(child.signal.aborted, false);
  const res = await builder;
  assertEquals(res.code, 124);

  // chaining a fresh signal onto an already-aborted parent still aborts
  const fresh = new KillController();
  const res2 = await $`sleep 60`.signal(parent.signal).signal(fresh.signal).noThrow();
  assertEquals(res2.code, 124);
  assertEquals(fresh.signal.aborted, false);

  // chaining an already-aborted AbortSignal with a fresh KillSignal still aborts
  const ac = new AbortController();
  ac.abort();
  const fresh2 = new KillController();
  const res3 = await $`sleep 60`.signal(ac.signal).signal(fresh2.signal).noThrow();
  assertEquals(res3.code, 124);
  assertEquals(fresh2.signal.aborted, false);
});

Deno.test("setup error in spawn cleans up previously acquired timers, streams, and files without closing caller streams", async () => {
  await withTempDir(async (tempDir) => {
    const goodPath = tempDir.join("good.txt");
    const badPath = tempDir.join("missing-dir/bad.txt");
    let streamClosed = false;
    const chunks: Uint8Array[] = [];
    const stream = new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(chunk);
      },
      close() {
        streamClosed = true;
      },
    });
    const lockedStream = new WritableStream<Uint8Array>();
    const lock = lockedStream.getWriter();
    try {
      // throws opening badPath after timeout + goodPath were already acquired
      assertThrows(() => {
        $`echo hi`.timeout("60s").stdout(goodPath).stderr(badPath).spawn();
      });
      // throws locking lockedStream after timeout + stream lock were already acquired
      assertThrows(() => {
        $`echo hi`.timeout("60s").stdout(stream).stderr(lockedStream).spawn();
      });
      // stream must be unlocked AND still open/writable for the caller
      assertEquals(stream.locked, false);
      assertEquals(streamClosed, false);
      const w = stream.getWriter();
      await w.write(new Uint8Array([42]));
      await w.close();
      assertEquals(chunks.length, 1);
    } finally {
      lock.releaseLock();
      await lockedStream.close();
    }
  });
});

Deno.test("pipe sequence supports |& (stdout and stderr) and handles stage rejection cleanly", async () => {
  const out = await $`deno eval 'console.log("out"); console.error("err");' |& cat`.env("NO_COLOR", "1").text();
  assertStringIncludes(out, "out");
  assertStringIncludes(out, "err");

  await assertRejects(() => $`(echo 1 &) | cat`.text(), Error, "Async commands are not supported");
  // sibling stage must be aborted and reaped rather than leaking its timer
  await assertRejects(() => $`sleep 60 | (echo 1 &)`.text(), Error, "Async commands are not supported");
});

Deno.test("negated pipeline does not invert exit or abort results", async () => {
  assertEquals(await $`! exit 0`.code(), 0);
  assertEquals(await $`! exit 5`.code(), 5);
  assertEquals(await $`! sleep 60`.timeout("50ms").code(), 124);
  assertEquals(await $`! (sleep 60)`.timeout("50ms").code(), 124);
  assertEquals(await $`! sleep 60 | cat`.timeout("50ms").code(), 124);
  assertEquals(await $`! deno eval 'setTimeout(() => {}, 60000)'`.timeout("200ms").code(), 124);
});

Deno.test("aborted command substitution aborts simple command, shell var, and redirect", async () => {
  assertEquals(await $`echo $(sleep 60)`.timeout("50ms").code(), 124);
  assertEquals(await $`X=$(sleep 60)`.timeout("50ms").code(), 124);
  await withTempDir(async (tempDir) => {
    assertEquals(await $`echo hi > "$(sleep 60)out.txt"`.cwd(tempDir).timeout("50ms").code(), 124);
    assertEquals(tempDir.join("out.txt").existsSync(), false);
  });
});

Deno.test("fd duplication redirects do not close parent redirect streams", async () => {
  await withTempDir(async (tempDir) => {
    await $`(echo a 2>&1; echo b) > out.txt`.cwd(tempDir);
    assertEquals(tempDir.join("out.txt").readTextSync(), "a\nb\n");

    tempDir.join("in.txt").writeSync("hello");
    // echo does not consume stdin, so cat must still read from the open parent fd
    const text = await $`(echo a <&0; cat) < in.txt`.cwd(tempDir).text();
    assertEquals(text, "a\nhello");
  });
});

Deno.test("input redirect validates fd and supports /dev/null", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("in.txt").writeSync("hi");
    assertEquals(await $`cat 0< in.txt`.cwd(tempDir).text(), "hi");

    const bad = await $`cat 2< in.txt`.cwd(tempDir).stderr("piped").noThrow();
    assertEquals(bad.code, 1);
    assertStringIncludes(bad.stderr, "only redirecting to stdin (0) is supported");

    assertEquals(await $`cat < /dev/null`.text(), "");
  });
});

Deno.test("command substitution does not leak shell option changes to parent", async () => {
  // set -e inside $(...) must not enable errexit in the enclosing single-line list
  assertEquals(await $`echo $(set -e; echo hi); false; echo after`.text(), "hi\nafter");
  // shopt -s failglob inside $(...) must not leak to the parent
  assertEquals(
    await $`echo $(shopt -s failglob; echo hi); echo *.definitely_nonexistent`.text(),
    "hi\n*.definitely_nonexistent",
  );
});

Deno.test("$? tracks last exit status without leaking to env", async () => {
  assertEquals(await $`echo $?`.text(), "0");
  assertEquals(await $`false; echo $?`.text(), "1");
  assertEquals(await $`(exit 42); echo $?`.text(), "42");
  assertEquals(await $`false || echo $?`.text(), "1");
  assertEquals(await $`! false; echo $?`.text(), "0");
  const envResult = await $`false; printenv ?`.env("?", undefined).noThrow().stdout("piped");
  assertEquals(envResult.code, 1);
});

Deno.test("quoted variables preserve whitespace, tilde stays literal, and unquoted whitespace splits words", async () => {
  const $args = mk$(
    new CommandBuilder().registerCommand("dump-args", (ctx) => {
      ctx.stdout.writeLine(JSON.stringify(ctx.args));
      return { code: 0 };
    }),
  );
  // quoted variable preserves leading, trailing, repeated spaces, tabs, and newlines
  assertEquals(
    await $args`dump-args "$X"`.env("X", "  a   b  ").text(),
    '["  a   b  "]',
  );
  assertEquals(
    await $args`dump-args "x$X-y"`.env("X", " a ").text(),
    '["x a -y"]',
  );
  assertEquals(
    await $args`dump-args "$X"`.env("X", "\tfoo\n").text(),
    '["\\tfoo\\n"]',
  );

  // tilde with spaces or glob metacharacters is neither split nor glob-expanded
  const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";
  assertEquals(
    await $args`dump-args ~/foo`.env(homeVar, "/Users/John Doe*").failglob().text(),
    '["/Users/John Doe*/foo"]',
  );

  // unquoted variable leading/trailing whitespace splits adjacent text into separate words
  assertEquals(
    await $args`dump-args a$X`.env("X", " b").text(),
    '["a","b"]',
  );
  assertEquals(
    await $args`dump-args $X/c`.env("X", "b ").text(),
    '["b","/c"]',
  );
});

Deno.test("prototype property names do not collide with commands or variables", async () => {
  assertEquals(await $`echo "[$toString][$constructor][$valueOf]"`.text(), "[][][]");
  const res = await $`toString`.noThrow().stderr("piped");
  assertEquals(res.code, 127);
  assertStringIncludes(res.stderr, "toString: command not found");
});

Deno.test("exportEnv does not double-apply cd changes in boolean lists and applies env deletions", async () => {
  const originalDir = process.cwd();
  const originalPwd = process.env.PWD;
  process.env.SHELL_PR3_UNSET_TEST = "present";
  try {
    await withTempDir(async (tempDir) => {
      tempDir.join("sub").mkdirSync();
      // if cd changes were replayed at the end of the boolean list, cd sub would fail with ENOENT after rm
      await $`cd sub && cd .. && rm -rf sub`.cwd(tempDir).exportEnv();
      assertEquals(fs.realpathSync(process.cwd()), tempDir.realPathSync().toString());
    });
    await $`echo ok`.env("SHELL_PR3_UNSET_TEST", undefined).exportEnv();
    assertEquals(process.env.SHELL_PR3_UNSET_TEST, undefined);
  } finally {
    delete process.env.SHELL_PR3_UNSET_TEST;
    process.chdir(originalDir);
    if (originalPwd === undefined) {
      delete process.env.PWD;
    } else {
      process.env.PWD = originalPwd;
    }
  }
});

Deno.test("cd updates PWD in exported env vars for child processes", async () => {
  await withTempDir(async (tempDir) => {
    const subDir = tempDir.join("sub");
    subDir.mkdirSync();
    const out = await $`cd sub && printenv PWD`.cwd(tempDir).env("PWD", tempDir.toString()).text();
    assertEquals(fs.realpathSync(out), subDir.realPathSync().toString());
  });
});

Deno.test("trailing comment line does not trigger multi-line errexit", async () => {
  const out = await $`false; echo still-runs
# trailing comment`.text();
  assertEquals(out, "still-runs");
});

Deno.test("glob expansion works inside directories with glob metacharacters and quoted specials", async () => {
  await withTempDir(async (tempDir) => {
    const bracketDir = tempDir.join("[id]");
    bracketDir.mkdirSync();
    bracketDir.join("a.txt").writeSync("a\n");
    bracketDir.join("b.txt").writeSync("b\n");
    assertEquals(await $`echo *.txt`.cwd(bracketDir).text(), "a.txt b.txt");

    // quoted extglob syntax and literal escape chars stay literal when combined with globs
    bracketDir.join("+(a)1.txt").writeSync("");
    bracketDir.join("aaa1.txt").writeSync("");
    assertEquals(await $`echo "+(a)"*.txt`.cwd(bracketDir).text(), "+(a)1.txt");

    // trailing `**` expands to files recursively
    bracketDir.join("sub").mkdirSync();
    bracketDir.join("sub/c.txt").writeSync("c\n");
    const all = await $`echo **`.cwd(bracketDir).text();
    assertStringIncludes(all, "a.txt");
    assertStringIncludes(all, path.join("sub", "c.txt"));

    // backticks stay literal across both quoted and unquoted variable expansions (important on Windows)
    const tickDir = tempDir.join("ticks");
    tickDir.mkdirSync();
    tickDir.join("a`b1.txt").writeSync("");
    tickDir.join("ab1.txt").writeSync("");
    assertEquals(await $`echo 'a\`b'*.txt`.cwd(tickDir).text(), "a`b1.txt");
    assertEquals(await $`echo $VAR*.txt`.cwd(tickDir).env("VAR", "a`b").text(), "a`b1.txt");

    if (process.platform !== "win32") {
      const backslashDir = tempDir.join("bs");
      backslashDir.mkdirSync();
      backslashDir.join("a\\b1.txt").writeSync("");
      backslashDir.join("ab1.txt").writeSync("");
      assertEquals(await $`echo 'a\\b'*.txt`.cwd(backslashDir).text(), "a\\b1.txt");

      // backslashes in unquoted variable expansions must not re-enable `?` or `{a,b}` syntax
      backslashDir.join("a\\?1.txt").writeSync("");
      backslashDir.join("a\\x1.txt").writeSync("");
      assertEquals(await $`echo $VAR*.txt`.cwd(backslashDir).env("VAR", "a\\?").text(), "a\\?1.txt");
      backslashDir.join("a\\{x,y\\}1.txt").writeSync("");
      backslashDir.join("a\\y1.txt").writeSync("");
      assertEquals(await $`echo $VAR*.txt`.cwd(backslashDir).env("VAR", "a\\{x,y\\}").text(), "a\\{x,y\\}1.txt");

      // quoted `*` adjacent to unquoted `*` stays literal when globstar is disabled
      backslashDir.join("*foo.txt").writeSync("");
      backslashDir.join("barfoo.txt").writeSync("");
      assertEquals(await $`echo "*"*.txt`.cwd(backslashDir).globstar(false).text(), "*foo.txt");
    }
  });
});

Deno.test("shebang recursion limit, empty -S expansion, and aborted -S evaluation fail cleanly", async () => {
  await withTempDir(async (tempDir) => {
    tempDir.join("a.sh").writeSync("#!/usr/bin/env ./b.sh\n");
    tempDir.join("b.sh").writeSync("#!/usr/bin/env ./a.sh\n");
    const cycleRes = await $`./a.sh`.cwd(tempDir).noThrow().stderr("piped");
    assertEquals(cycleRes.code, 126);
    assertStringIncludes(cycleRes.stderr, "too many levels of shebang recursion");

    tempDir.join("empty.sh").writeSync("#!/usr/bin/env -S $UNSET_SHEBANG_VAR\n");
    const emptyRes = await $`./empty.sh`.cwd(tempDir).env("UNSET_SHEBANG_VAR", undefined).noThrow().stderr("piped");
    assertEquals(emptyRes.code, 126);
    assertStringIncludes(emptyRes.stderr, "invalid shebang");

    tempDir.join("slow.sh").writeSync("#!/usr/bin/env -S $(sleep 60)\n");
    assertEquals(await $`./slow.sh`.cwd(tempDir).timeout("50ms").code(), 124);
  });
});

Deno.test("captureCombined keeps stdout, stderr, and combined distinct", async () => {
  const result = await $`deno eval -q 'console.log("out"); console.error("err");'`.captureCombined();
  assertEquals(result.stdout, "out\n");
  assertEquals(result.stderr, "err\n");
  assertStringIncludes(result.combined, "out");
  assertStringIncludes(result.combined, "err");
});

Deno.test("CommandResult and ShellError respect encoding, memoize empty/null, and preserve errorTail labels", async () => {
  // latin1 bytes (0xe9 = é) decoded via .encoding("latin1") on stdout, combined, and ShellError
  const latin1Script = "await Deno.stdout.write(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]));";
  const okRes = await $`deno eval ${latin1Script}`.encoding("latin1").captureCombined();
  assertEquals(okRes.stdout, "café\n");
  assertEquals(okRes.combined, "café\n");

  const failRes = await assertRejects(
    async () => {
      await $`deno eval ${latin1Script + " Deno.exit(1);"}`.encoding("latin1").stdout("null").errorTail();
    },
    ShellError,
  );
  assertEquals(failRes.stdout, "café\n");
  assertStringIncludes(failRes.message, "café");

  // empty output and JSON null memoize cleanly on repeated access
  const emptyRes = await $`true`.stdout("piped");
  assertEquals(emptyRes.stdout, "");
  assertEquals(emptyRes.stdout, "");
  const nullJsonRes = await $`echo null`.stdout("piped");
  assertEquals(nullJsonRes.stdoutJson, null);
  assertEquals(nullJsonRes.stdoutJson, null);

  // non-combined errorTail with identical stdout and stderr still keeps stream labels
  const sameErr = await assertRejects(
    async () => {
      await $`deno eval 'console.log("same"); console.error("same"); Deno.exit(1);'`
        .stdout("null")
        .stderr("null")
        .errorTail();
    },
    ShellError,
  );
  assertStringIncludes(sameErr.message, "stderr:\nsame");
  assertStringIncludes(sameErr.message, "stdout:\nsame");

  // combined errorTail with stdout disabled leaves err.stdout empty
  const stderrOnly = await assertRejects(
    async () => {
      await $`deno eval 'console.log("out"); console.error("err"); Deno.exit(1);'`
        .stdout("null")
        .stderr("null")
        .errorTail({ combined: true, stdout: false });
    },
    ShellError,
  );
  assertEquals(stderrOnly.stdout, "");
  assertStringIncludes(stderrOnly.stderr, "err");
});

Deno.test("Uint8Array output redirect resets position on re-spawn and reports buffer length on overflow", async () => {
  const buf = new Uint8Array(4);
  const cmd = $`echo hi > ${buf}`;
  await cmd;
  assertEquals(new TextDecoder().decode(buf.subarray(0, 3)), "hi\n");
  // second spawn must overwrite from position 0 instead of overflowing
  buf.fill(0);
  await cmd;
  assertEquals(new TextDecoder().decode(buf.subarray(0, 3)), "hi\n");

  const small = new Uint8Array(2);
  const errRes = await $`echo hello > ${small}`.noThrow().stderr("piped");
  assertEquals(errRes.code, 1);
  assertStringIncludes(errRes.stderr, "(length: 2)");
});

Deno.test("linesIter defers spawn, runs async beforeCommand, respects encoding, and cleans up on stream error", async () => {
  let hookCalls = 0;
  const cmd = $`printenv GREETING`.beforeCommand(async (builder) => {
    await Promise.resolve();
    hookCalls++;
    return builder.env("GREETING", "hello");
  });
  // creating the iterator does not spawn until iterated
  const unused = cmd.linesIter();
  assertEquals(hookCalls, 0);
  await unused.return?.();
  assertEquals(hookCalls, 0);

  const lines: string[] = [];
  for await (const line of cmd.linesIter()) {
    lines.push(line);
  }
  assertEquals(hookCalls, 1);
  assertEquals(lines, ["hello"]);

  // respects .encoding(...)
  const latin1Lines: string[] = [];
  const latin1Cmd = $`deno eval 'await Deno.stdout.write(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]));'`
    .encoding("latin1");
  for await (const line of latin1Cmd.linesIter()) {
    latin1Lines.push(line);
  }
  assertEquals(latin1Lines, ["café"]);

  // invalid encoding fails before spawning without leaking a child process
  await assertRejects(
    async () => {
      for await (const _line of $`sleep 60`.encoding("not-a-valid-encoding").linesIter()) {
        // unreachable
      }
    },
    RangeError,
  );

  // stream acquisition failure (captureCombined) kills and reaps the child cleanly
  await assertRejects(
    async () => {
      for await (const _line of $`sleep 60`.captureCombined().linesIter()) {
        // unreachable
      }
    },
    Error,
    "No pipe available",
  );
});

Deno.test("pipe supports async beforeCommand hooks and propagates downstream signal to upstream", async () => {
  const upstream = $`printenv VAL`.beforeCommand(async (b) => {
    await Promise.resolve();
    return b.env("VAL", "piped-async");
  });
  assertEquals(await upstream.pipe($`cat`).text(), "piped-async");

  const started = Promise.withResolvers<void>();
  const upstreamSignals: Signal[] = [];
  const $local = mk$(new CommandBuilder().registerCommand("wait-sig", async (ctx) => {
    started.resolve();
    if (ctx.signal.aborted) {
      return { code: 124 };
    }
    const done = Promise.withResolvers<void>();
    ctx.signal.addListener((sig) => {
      upstreamSignals.push(sig);
      done.resolve();
    });
    await done.promise;
    return { code: 124 };
  }));
  const controller = new KillController();
  const child = $local`wait-sig`.pipe($`cat`).signal(controller.signal).noThrow().spawn();
  await started.promise;
  controller.kill("SIGINT");
  const res = await child;
  assertEquals(res.code, 124);
  // SIGINT proves the linked signal forwarded the exact downstream signal rather
  // than falling back to streamReader.cancel()'s default SIGTERM
  assertEquals(upstreamSignals[0], "SIGINT");
});

Deno.test("beforeCommandSync can add async beforeCommand hooks and beforeCommand unwraps { commandBuilder }", async () => {
  const syncAddsAsync = $`printenv ADDED`
    .beforeCommandSync((b) =>
      b.beforeCommand(async (inner) => {
        await Promise.resolve();
        return inner.env("ADDED", "from-sync-added-async");
      })
    );
  assertEquals(await syncAddsAsync.text(), "from-sync-added-async");
  assertThrows(
    () => syncAddsAsync.spawn(),
    Error,
    ".spawn() cannot be used when .beforeCommand() hooks are registered",
  );

  const out2 = await $`echo placeholder`
    .beforeCommand(async () => {
      await Promise.resolve();
      return { commandBuilder: new CommandBuilder().command("echo replaced").stdout("piped") };
    })
    .text();
  assertEquals(out2, "replaced");
});

Deno.test("printCommand still logs when tailDisplay has no active TTY streams", async () => {
  const logs: string[] = [];
  const cmd = $`echo hello`.printCommand().tailDisplay().quiet();
  cmd.setPrintCommandLogger((...args) => logs.push(args.join(" ")));
  assertEquals(await cmd.text(), "hello");
  assertEquals(logs, ["echo hello"]);
});

Deno.test("touch preserves existing file contents, updates mtime, and supports absolute paths", async () => {
  await withTempDir(async (dir) => {
    const file = dir.join("keep.txt");
    file.writeSync("important data");
    const past = new Date(Date.now() - 60_000);
    await fs.promises.utimes(file.toString(), past, past);

    await $`touch ${file}`;
    assertEquals(file.readTextSync(), "important data");
    const stat = await fs.promises.stat(file.toString());
    assert(stat.mtimeMs > past.getTime() + 1000, "mtime should be updated");

    const absNew = dir.join("abs-created.txt");
    await $`touch ${absNew}`;
    assertEquals(absNew.readTextSync(), "");

    const subDir = dir.join("sub");
    subDir.mkdirSync();
    await $`touch ${subDir}`;
    assert(subDir.isDirSync());

    const emptyRes = await $`touch ""`.cwd(dir).noThrow().stderr("piped");
    assertEquals(emptyRes.code, 1);
    assertStringIncludes(emptyRes.stderr, "cannot touch ''");
  });
});

Deno.test("cat handles partial writers and preserves non-zero exit code across operands", async () => {
  await withTempDir(async (dir) => {
    dir.join("ok.txt").writeSync("hello world");
    // partial writer that accepts at most 2 bytes per writeSync call
    const chunks: Uint8Array[] = [];
    const partialWriter = {
      writeSync(p: Uint8Array): number {
        const n = Math.min(2, p.length);
        chunks.push(p.slice(0, n));
        return n;
      },
    };
    await $`cat ok.txt`.cwd(dir).stdout(partialWriter);
    const total = chunks.reduce((sum, c) => sum + c.length, 0);
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      combined.set(c, offset);
      offset += c.length;
    }
    assertEquals(new TextDecoder().decode(combined), "hello world");

    // missing file followed by existing file must still output existing file and exit 1
    const res = await $`cat missing.txt ok.txt`.cwd(dir).noThrow().stdout("piped").stderr("piped");
    assertEquals(res.code, 1);
    assertEquals(res.stdout, "hello world");
    assertStringIncludes(res.stderr, "missing.txt");
  });
});

Deno.test("sleep sums multiple args, rejects trailing garbage, and handles already-aborted signal", async () => {
  const start = performance.now();
  await $`sleep 0.08 0.08`;
  assert(performance.now() - start >= 140, "sleep should sum all operands");

  const bad1 = await $`sleep 1abc`.noThrow().stderr("piped");
  assertEquals(bad1.code, 1);
  assertStringIncludes(bad1.stderr, "error parsing argument");

  const bad2 = await $`sleep Infinity`.noThrow().stderr("piped");
  assertEquals(bad2.code, 1);
  assertStringIncludes(bad2.stderr, "error parsing argument");

  const ac = new AbortController();
  ac.abort();
  const abortStart = performance.now();
  const aborted = await $`sleep 60`.signal(ac.signal).noThrow();
  assertEquals(aborted.code, 124);
  assert(performance.now() - abortStart < 1000);
});

Deno.test("test follows symlinks for -f/-d/-e/-s and treats ENOTDIR as false", async () => {
  await withTempDir(async (dir) => {
    dir.join("file.txt").writeSync("abc");
    dir.join("empty.txt").writeSync("");
    dir.join("sub").mkdirSync();

    // ENOTDIR returns exit code 1 (false), not 2 (error)
    assertEquals(await $`test -e file.txt/child`.cwd(dir).code(), 1);
    assertEquals(await $`test -f file.txt/child`.cwd(dir).code(), 1);
    assertEquals(await $`test -L file.txt/child`.cwd(dir).code(), 1);

    if (process.platform !== "win32") {
      await fs.promises.symlink("file.txt", dir.join("link-file").toString());
      await fs.promises.symlink("sub", dir.join("link-dir").toString());
      await fs.promises.symlink("nonexistent", dir.join("broken-link").toString());
      await fs.promises.symlink("loop", dir.join("loop").toString());

      assertEquals(await $`test -f link-file`.cwd(dir).code(), 0);
      assertEquals(await $`test -s link-file`.cwd(dir).code(), 0);
      assertEquals(await $`test -d link-dir`.cwd(dir).code(), 0);
      assertEquals(await $`test -e link-dir`.cwd(dir).code(), 0);
      assertEquals(await $`test -e broken-link`.cwd(dir).code(), 1);
      assertEquals(await $`test -L broken-link`.cwd(dir).code(), 0);
      // cyclic symlink returns false (exit 1) for stat-based tests and true (exit 0) for -L
      assertEquals(await $`test -e loop`.cwd(dir).code(), 1);
      assertEquals(await $`test -f loop`.cwd(dir).code(), 1);
      assertEquals(await $`test -d loop`.cwd(dir).code(), 1);
      assertEquals(await $`test -s loop`.cwd(dir).code(), 1);
      assertEquals(await $`test -L loop`.cwd(dir).code(), 0);
    }
  });
});

Deno.test("exit handles negative multiples of 256 and rejects non-integer suffixes", async () => {
  assertEquals(await $`exit -256`.code(), 0);
  assertEquals(await $`exit -257`.code(), 255);
  assertEquals(await $`exit -512`.code(), 0);

  const bad1 = await $`exit 1abc`.noThrow().stderr("piped");
  assertEquals(bad1.code, 2);
  assertStringIncludes(bad1.stderr, "numeric argument required");

  const bad2 = await $`exit 1.5`.noThrow().stderr("piped");
  assertEquals(bad2.code, 2);
  assertStringIncludes(bad2.stderr, "numeric argument required");
});

Deno.test("mkdir and rm preserve leading spaces and rm validates all paths before deleting", async () => {
  await withTempDir(async (dir) => {
    await $`mkdir " leading"`.cwd(dir);
    assert(dir.join(" leading").isDirSync());
    await $`rm " leading"`.cwd(dir);
    assertEquals(dir.join(" leading").existsSync(), false);

    // if a later operand is invalid (root dir), earlier operands must not be deleted
    const keepFile = dir.join("keep.txt");
    keepFile.writeSync("keep");
    const rootDir = path.parse(dir.toString()).root;
    const res = await $`rm keep.txt ${rootDir}`.cwd(dir).noThrow().stderr("piped");
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Cannot delete root directory");
    assert(keepFile.existsSync());
  });
});

Deno.test("cp and mv handle symlinked source and destination directories", {
  ignore: process.platform === "win32",
}, async () => {
  await withTempDir(async (dir) => {
    dir.join("real-src").mkdirSync();
    dir.join("real-src/a.txt").writeSync("from-src");
    dir.join("real-dst").mkdirSync();
    await fs.promises.symlink("real-src", dir.join("src-link").toString());
    await fs.promises.symlink("real-dst", dir.join("dst-link").toString());

    // cp -r from symlinked directory copies its contents
    await $`cp -r src-link copied`.cwd(dir);
    assertEquals(dir.join("copied/a.txt").readTextSync(), "from-src");

    // cp without -r from symlinked directory errors cleanly
    assertStringIncludes(await getStdErr($`cp src-link copied2`.cwd(dir)), "source was a directory");

    // cp and mv into symlinked directory place files inside the target dir instead of replacing the symlink
    dir.join("one.txt").writeSync("1");
    dir.join("two.txt").writeSync("2");
    await $`cp one.txt dst-link`.cwd(dir);
    assert((await fs.promises.lstat(dir.join("dst-link").toString())).isSymbolicLink());
    assertEquals(dir.join("real-dst/one.txt").readTextSync(), "1");

    await $`mv two.txt dst-link`.cwd(dir);
    assert((await fs.promises.lstat(dir.join("dst-link").toString())).isSymbolicLink());
    assertEquals(dir.join("real-dst/two.txt").readTextSync(), "2");
    assertEquals(dir.join("two.txt").existsSync(), false);

    // self-copy and copy-into-self via symlinks are rejected without data loss or infinite recursion
    assertStringIncludes(await getStdErr($`cp -r src-link/. real-src`.cwd(dir)), "are the same file");
    assertStringIncludes(await getStdErr($`cp -r real-src src-link`.cwd(dir)), "into itself");
    assertEquals(dir.join("real-src/a.txt").readTextSync(), "from-src");

    // copying a file symlink onto its target does not truncate the target
    dir.join("orig.txt").writeSync("intact");
    await fs.promises.symlink("orig.txt", dir.join("orig-link").toString());
    assertStringIncludes(await getStdErr($`cp orig-link orig.txt`.cwd(dir)), "are the same file");
    assertEquals(dir.join("orig.txt").readTextSync(), "intact");

    // mv over a cyclic symlink replaces the symlink cleanly instead of failing with ELOOP
    await fs.promises.symlink("loop", dir.join("loop").toString());
    dir.join("replace.txt").writeSync("replaced");
    await $`mv replace.txt loop`.cwd(dir);
    assertEquals((await fs.promises.lstat(dir.join("loop").toString())).isSymbolicLink(), false);
    assertEquals(dir.join("loop").readTextSync(), "replaced");
  });
});

Deno.test("printenv preserves argument order and duplicates and export ignores empty names", async () => {
  const res = await $`printenv B A B`.env("A", "1").env("B", "2").stdout("piped");
  assertEquals(res.code, 0);
  assertEquals(res.stdout, "2\n1\n2\n");

  const protoRes = await $`printenv toString`.noThrow().stdout("piped");
  assertEquals(protoRes.code, 1);
  assertEquals(protoRes.stdout, "\n");

  const exported = await $`export =bad GOOD=ok && printenv GOOD`.stdout("piped");
  assertEquals(exported.code, 0);
  assertEquals(exported.stdout, "ok\n");
});

Deno.test("cat and pipelines transfer >64KiB payloads accurately and preserve exit codes", async () => {
  await withTempDir(async (dir) => {
    const payload = new Uint8Array(200 * 1024);
    for (let i = 0; i < payload.length; i++) {
      // mix high bits so each 64 KiB chunk has distinct byte content
      payload[i] = ((i * 31) ^ (i >>> 8) ^ (i >>> 16)) & 0xff;
    }
    const bigFile = dir.join("big.bin");
    bigFile.writeSync(payload);

    const direct = await $`cat ${bigFile}`.stdout("piped");
    assertEquals(direct.stdoutBytes, payload);

    const piped = await $`cat ${bigFile} | cat | cat`.stdout("piped");
    assertEquals(piped.stdoutBytes, payload);

    // pipeline exit codes with and without pipefail (final stage wired directly to stdout)
    assertEquals(await $`exit 3 | exit 5 | true`.noThrow().code(), 0);
    assertEquals(await $`exit 3 | exit 5 | true`.pipefail().noThrow().code(), 5);
    assertEquals(await $`true | exit 7`.noThrow().code(), 7);
    assertEquals(await $`true | exit 7`.pipefail().noThrow().code(), 7);

    // final stage redirect overrides outer stdout cleanly
    const outFile = dir.join("out.txt");
    const redirected = await $`echo hello | cat > ${outFile}`.stdout("piped");
    assertEquals(redirected.stdout, "");
    assertEquals(outFile.readTextSync(), "hello\n");
  });
});

Deno.test("ShellEnv CoW and simple-command context isolation prevent env, cwd, and shellOptions leaks", async () => {
  await withTempDir(async (dir) => {
    dir.join("sub").mkdirSync();

    // prefix assignment does not leak to following commands
    const prefixRes = await $`FOO=temp echo $FOO; echo "after:$FOO"`.cwd(dir).env("FOO", "orig").stdout("piped");
    assertEquals(prefixRes.stdout, "temp\nafter:orig\n");

    // subshell and command substitution mutations do not leak to outer shell
    const subRes =
      await $`export A=1; (export A=2; cd sub; echo $A); echo "$(export A=3; cd sub; echo $A)"; echo "$A:$(pwd)"`
        .cwd(dir)
        .stdout("piped");
    const realDir = fs.realpathSync(dir.toString());
    const lines = subRes.stdout.trim().split("\n");
    assertEquals(lines[0], "2");
    assertEquals(lines[1], "3");
    assertEquals(lines[2].startsWith("1:"), true);
    assertEquals(fs.realpathSync(lines[2].slice(2)), realDir);

    // custom command mutating context.shellOptions must not mutate enclosing shell options
    const mutated = await $`mutate_opts; exit 4 | true`
      .registerCommand("mutate_opts", (ctx) => {
        ctx.shellOptions.pipefail = true;
        return { code: 0 };
      })
      .noThrow()
      .code();
    assertEquals(mutated, 0);
  });
});

Deno.test("interpolated command builders remain isolated across repeated executions", async () => {
  let count = 0;
  const inner = $`counter`.registerCommand("counter", (ctx) => {
    count++;
    ctx.stdout.writeLine(`run-${count}`);
    return { code: 0 };
  });
  const outer = $`echo val:${inner}`;
  assertEquals(await outer.text(), "val:run-1");
  assertEquals(await outer.text(), "val:run-2");
});
