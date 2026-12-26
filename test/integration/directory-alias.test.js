const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Total Commander directory alias classification", () => {
  let directory, temporaryRoot, shellSpies, external;
  beforeEach(async (t) => {
    shellSpies = {};
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      shellSpies[name] = t.mock.method(lumine.shell, name, async () =>
        name === "openApplication" ? 17 : "",
      );
    temporaryRoot = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(temporaryRoot, "totalcmd-alias-")));
    external = (
      await lumine.packages.activatePackage("open-external")
    ).mainModule.provideOpenExternal();
    await lumine.packages.activatePackage("open-in-totalcmd");
    lumine.config.set("open-in-totalcmd.path", "mock-totalcmd.exe");
  });
  afterEach(async () => {
    await Promise.allSettled(
      Object.values(shellSpies).flatMap((spy) => spy.mock.calls.map((call) => call.result)),
    );
    await lumine.packages.deactivatePackage("open-in-totalcmd");
    await lumine.packages.deactivatePackage("open-external");
    lumine.config.unset("open-in-totalcmd.path");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(temporaryRoot, directory);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
      throw Error("Alias fixture escaped its root");
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  it("opens an actual directory junction or symlink with the original alias argument", async () => {
    const target = path.join(directory, "target"),
      alias = path.join(directory, "directory alias");
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias, "junction");
    assert.equal(await external.openExternal(alias), "");
    assert.deepEqual(
      shellSpies.openApplication.mock.calls.map((call) => call.arguments),
      [["mock-totalcmd.exe", ["/O", "/T", "/S", `/L=${alias}`]]],
    );
    assert.equal(shellSpies.openPath.mock.callCount(), 0);
  });
  it("still falls through for a regular file without launching an application", async () => {
    const file = path.join(directory, "regular.txt");
    fs.writeFileSync(file, "regular");
    assert.equal(await external.openExternal(file), "");
    assert.equal(shellSpies.openApplication.mock.callCount(), 0);
    assert.deepEqual(
      shellSpies.openPath.mock.calls.map((call) => call.arguments),
      [[file]],
    );
  });
  it("keeps a failed configured launch claimed instead of using a system fallback", async (t) => {
    const target = path.join(directory, "target"),
      alias = path.join(directory, "alias");
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias, "junction");
    shellSpies.openApplication.mock.mockImplementation(
      ((value) => () => {
        return Promise.reject(value);
      })(new Error("mock launch refused")),
    );
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(await external.openExternal(alias), "");
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        warning.mock.calls,
        [
          "Cannot open Total Commander",
          {
            detail: "mock-totalcmd.exe\n\nmock launch refused",
          },
        ],
      ),
    );
    assert.equal(shellSpies.openPath.mock.callCount(), 0);
  });
});
