import { assertEquals } from "@std/assert";
import { parseArgKinds } from "./args.ts";

Deno.test("parses", () => {
  const data = [
    "-f",
    "-ab",
    "--force",
    "testing",
    "other",
    "-1",
    "-6.4",
    "-.5",
    "-1f",
    "-Infinity",
    "--",
    "--test",
    "-t",
  ];
  const args = parseArgKinds(data);

  assertEquals(args, [
    { arg: "f", kind: "ShortFlag" },
    { arg: "a", kind: "ShortFlag" },
    { arg: "b", kind: "ShortFlag" },
    { arg: "force", kind: "LongFlag" },
    { arg: "testing", kind: "Arg" },
    { arg: "other", kind: "Arg" },
    { arg: "-1", kind: "Arg" },
    { arg: "-6.4", kind: "Arg" },
    { arg: "-.5", kind: "Arg" },
    { arg: "1", kind: "ShortFlag" },
    { arg: "f", kind: "ShortFlag" },
    { arg: "I", kind: "ShortFlag" },
    { arg: "n", kind: "ShortFlag" },
    { arg: "f", kind: "ShortFlag" },
    { arg: "i", kind: "ShortFlag" },
    { arg: "n", kind: "ShortFlag" },
    { arg: "i", kind: "ShortFlag" },
    { arg: "t", kind: "ShortFlag" },
    { arg: "y", kind: "ShortFlag" },
    { arg: "--test", kind: "Arg" },
    { arg: "-t", kind: "Arg" },
  ]);
});
