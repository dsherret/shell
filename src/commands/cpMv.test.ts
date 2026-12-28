import { assert, assertEquals, assertRejects } from "@std/assert";
import { createTempDir } from "@david/temp";
import * as fs from "node:fs";
import * as path from "node:path";
import { movePath } from "./cpMv.ts";

function exdevRename(): Promise<void> {
  return Promise.reject(Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" }));
}

Deno.test("movePath EXDEV fallback moves regular file, replaces symlink without following it, and handles read-only target", async () => {
  await using tempDir = await createTempDir();
  const root = tempDir.path.toString();

  // regular file to new path
  const src1 = path.join(root, "src1.txt");
  const dst1 = path.join(root, "dst1.txt");
  fs.writeFileSync(src1, "hello");
  await movePath(src1, dst1, { rename: exdevRename });
  assertEquals(fs.existsSync(src1), false);
  assertEquals(fs.readFileSync(dst1, "utf8"), "hello");

  if (process.platform !== "win32") {
    // regular file over existing symlink replaces symlink entry without clobbering its target
    const target = path.join(root, "target.txt");
    const link = path.join(root, "link.txt");
    const src2 = path.join(root, "src2.txt");
    fs.writeFileSync(target, "keep-target");
    fs.symlinkSync(target, link);
    fs.writeFileSync(src2, "replacement");

    await movePath(src2, link, { rename: exdevRename });
    assertEquals(fs.existsSync(src2), false);
    assertEquals(fs.lstatSync(link).isSymbolicLink(), false);
    assertEquals(fs.readFileSync(link, "utf8"), "replacement");
    assertEquals(fs.readFileSync(target, "utf8"), "keep-target");

    // moving a symlink preserves existing destination if creating the new symlink fails
    const srcLink = path.join(root, "src-link");
    const existingDest = path.join(root, "existing.txt");
    fs.symlinkSync("some-target", srcLink);
    fs.writeFileSync(existingDest, "must-survive");
    await assertRejects(
      () =>
        movePath(srcLink, existingDest, {
          rename: exdevRename,
          symlink: () => Promise.reject(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })),
        }),
      Error,
      "EPERM",
    );
    assertEquals(fs.readFileSync(existingDest, "utf8"), "must-survive");
    assert(fs.lstatSync(srcLink).isSymbolicLink());

    // moving a symlink onto a destination succeeds and preserves link target
    const dstLink = path.join(root, "dst-link");
    await movePath(srcLink, dstLink, { rename: exdevRename });
    assertEquals(fs.existsSync(srcLink), false);
    assert(fs.lstatSync(dstLink).isSymbolicLink());
    assertEquals(fs.readlinkSync(dstLink), "some-target");

    // moving a file over a read-only target in a writable directory succeeds
    const srcRo = path.join(root, "src-ro.txt");
    const dstRo = path.join(root, "dst-ro.txt");
    fs.writeFileSync(srcRo, "new-content");
    fs.writeFileSync(dstRo, "old-content");
    fs.chmodSync(dstRo, 0o444);
    await movePath(srcRo, dstRo, { rename: exdevRename });
    assertEquals(fs.existsSync(srcRo), false);
    assertEquals(fs.readFileSync(dstRo, "utf8"), "new-content");
  }
});

Deno.test("movePath EXDEV fallback handles directory moves and refuses overwriting files or non-empty dirs", async () => {
  await using tempDir = await createTempDir();
  const root = tempDir.path.toString();

  const srcDir = path.join(root, "src-dir");
  fs.mkdirSync(srcDir);
  fs.writeFileSync(path.join(srcDir, "a.txt"), "data");

  // directory over existing regular file -> ENOTDIR
  const destFile = path.join(root, "dest-file");
  fs.writeFileSync(destFile, "file-data");
  await assertRejects(() => movePath(srcDir, destFile, { rename: exdevRename }), Error, "ENOTDIR");
  assertEquals(fs.readFileSync(destFile, "utf8"), "file-data");
  assert(fs.existsSync(path.join(srcDir, "a.txt")));

  // directory over non-empty directory -> ENOTEMPTY
  const nonEmptyDest = path.join(root, "non-empty");
  fs.mkdirSync(nonEmptyDest);
  fs.writeFileSync(path.join(nonEmptyDest, "keep.txt"), "keep");
  await assertRejects(() => movePath(srcDir, nonEmptyDest, { rename: exdevRename }), Error, "ENOTEMPTY");
  assertEquals(fs.readFileSync(path.join(nonEmptyDest, "keep.txt"), "utf8"), "keep");
  assert(fs.existsSync(path.join(srcDir, "a.txt")));

  // file over directory -> EISDIR
  await assertRejects(() => movePath(destFile, nonEmptyDest, { rename: exdevRename }), Error, "EISDIR");
  assert(fs.existsSync(destFile));

  // directory over existing empty directory -> replaces cleanly
  const emptyDest = path.join(root, "empty-dest");
  fs.mkdirSync(emptyDest);
  await movePath(srcDir, emptyDest, { rename: exdevRename });
  assertEquals(fs.existsSync(srcDir), false);
  assertEquals(fs.readFileSync(path.join(emptyDest, "a.txt"), "utf8"), "data");
});
