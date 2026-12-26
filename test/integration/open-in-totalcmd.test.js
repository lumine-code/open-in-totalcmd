const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Disposable } = require("lumine");

describe("open-in-totalcmd", () => {
  let openExternalModule, mainModule, tempDir, tempFile, exePath, launch, shellSpies, temporaryRoot;

  beforeEach(async (t) => {
    shellSpies = {};
    // Baseline junction cases may decline the handler. Stub the actual system
    // fallback too, before activation: no native GUI app may be launched.
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      shellSpies[name] = t.mock.method(lumine.shell, name, async () =>
        name === "openApplication" ? 4242 : "",
      );
    launch = shellSpies.openApplication;
    openExternalModule = (await lumine.packages.activatePackage("open-external")).mainModule;
    mainModule = (await lumine.packages.activatePackage("open-in-totalcmd")).mainModule;
    temporaryRoot = fs.realpathSync.native(os.tmpdir());
    tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(temporaryRoot, "open-in-totalcmd-")));
    tempFile = path.join(tempDir, "file & 100% [model].txt");
    fs.writeFileSync(tempFile, "content");
    exePath = path.join(
      path.parse(tempDir).root,
      "Program Files",
      "Total Commander & Tests",
      "TOTALCMD64.EXE",
    );
    lumine.config.set("open-in-totalcmd.path", exePath);
  });

  afterEach(async () => {
    await Promise.allSettled(
      Object.values(shellSpies).flatMap((spy) => spy.mock.calls.map((call) => call.result)),
    );
    lumine.config.unset("open-in-totalcmd.path");
    await lumine.packages.deactivatePackage("open-in-totalcmd");
    await lumine.packages.deactivatePackage("open-external");
    await lumine.fileWatchClient.settlePendingTeardown();
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    const relative = path.relative(temporaryRoot, tempDir);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
      throw Error("Total Commander fixture escaped its root");
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function getHandler() {
    return openExternalModule.handlers.find(
      ({ handler, active }) =>
        active && typeof handler.openExternal === "function" && handler.priority === 0,
    )?.handler;
  }

  it("registers a handler with the open-external service", () => {
    assert.notEqual(mainModule.handlerDisposable, null);
    const handler = getHandler();
    assert.notEqual(handler, undefined);
    assert.equal(Number.isFinite(handler.priority), true);
    assert.equal(typeof handler.showInFolder, "function");
  });

  it("observes the executable path setting", () => {
    lumine.config.set("open-in-totalcmd.path", "custom/path/TOTALCMD64.EXE");
    assert.equal(mainModule.exePath, "custom/path/TOTALCMD64.EXE");
  });

  it("does not handle plain files in openExternal", async () => {
    const result = await getHandler().openExternal(tempFile);
    assert.equal(result, undefined);
    assert.equal(launch.mock.callCount(), 0);
  });

  it("opens directories with the configured executable", async () => {
    const directory = path.join(tempDir, "folder & 100% [model]");
    fs.mkdirSync(directory);
    assert.equal(await getHandler().openExternal(directory), 4242);
    assert.deepEqual(
      launch.mock.calls.map((call) => call.arguments),
      [[exePath, ["/O", "/T", "/S", `/L=${directory}`]]],
    );
  });

  it("shows files in the configured executable", async () => {
    assert.equal(await getHandler().showInFolder(tempFile), 4242);
    assert.deepEqual(
      launch.mock.calls.map((call) => call.arguments),
      [[exePath, ["/O", "/T", "/S", "/A", "/P", `/L=${tempFile}`]]],
    );
  });

  for (const [operation, target, fallback] of [
    ["openExternal", () => tempDir, "openPath"],
    ["showInFolder", () => tempFile, "showItemInFolder"],
  ]) {
    it(`reports a failed ${operation} launch and keeps the request claimed`, async (t) => {
      launch.mock.mockImplementation(
        ((value) => () => {
          return Promise.reject(value);
        })(new Error("Executable not found")),
      );
      const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
      const systemFallback = shellSpies[fallback];
      assert.equal(await openExternalModule[operation](target()), "");
      assert.equal(launch.mock.callCount(), 1);
      assert.deepEqual(
        warning.mock.calls.map((call) => call.arguments),
        [
          [
            "Cannot open Total Commander",
            {
              detail: `${exePath}\n\nExecutable not found`,
            },
          ],
        ],
      );
      assert.equal(systemFallback.mock.callCount(), 0);
    });
  }

  it("does not claim a missing directory as an external open", async () => {
    await assert.rejects(getHandler().openExternal(path.join(tempDir, "missing")));
    assert.equal(launch.mock.callCount(), 0);
  });

  it("removes its handler on deactivation", async () => {
    assert.notEqual(getHandler(), undefined);
    await lumine.packages.deactivatePackage("open-in-totalcmd");
    assert.equal(getHandler(), undefined);
  });

  it("removes only the handler owned by a disconnected provider", (t) => {
    const original = mainModule.handlerDisposable;
    const disposeFirst = t.mock.fn();
    const disposeSecond = t.mock.fn();
    const first = new Disposable(disposeFirst);
    const second = new Disposable(disposeSecond);
    const firstEdge = mainModule.consumeOpenExternal({ registerHandler: () => first });
    const secondEdge = mainModule.consumeOpenExternal({ registerHandler: () => second });
    try {
      firstEdge.dispose();
      assert.equal(disposeFirst.mock.callCount(), 1);
      assert.equal(disposeSecond.mock.callCount(), 0);
      assert.equal(mainModule.handlerDisposable, second);
      secondEdge.dispose();
      assert.equal(disposeSecond.mock.callCount(), 1);
      assert.equal(mainModule.handlerDisposable, null);
    } finally {
      firstEdge.dispose();
      secondEdge.dispose();
      mainModule.handlerDisposable = original;
    }
  });

  it("can disconnect its provider after deactivation", (t) => {
    const original = mainModule.handlerDisposable;
    const disposeHandler = t.mock.fn();
    const registration = new Disposable(disposeHandler);
    const edge = mainModule.consumeOpenExternal({ registerHandler: () => registration });
    try {
      mainModule.deactivate();
      assert.equal(mainModule.handlerDisposable, null);
      assert.doesNotThrow(() => edge.dispose());
      assert.equal(disposeHandler.mock.callCount(), 1);
    } finally {
      edge.dispose();
      mainModule.activate();
      mainModule.handlerDisposable = original;
    }
  });
});
