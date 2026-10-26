// Exercise the shared shelf against a real Electron window and isolated fixtures.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { _electron } from "playwright";

const directory = await fs.mkdtemp(path.join(os.tmpdir(), "kaleid-shelf-fit-"));
const artifacts = path.resolve("artifacts/archive-shelf-responsive");
await fs.mkdir(artifacts, { recursive: true });
const env = {
  ...process.env,
  MEDIA_BROWSER_TEST_DATA: path.join(directory, "data"),
};
delete env.ELECTRON_RUN_AS_NODE;
let app, page;
const errors = [],
  results = [];

async function metrics() {
  return page.locator(".archive-shelf").evaluate((shelf) => {
    const rect = (node) => {
      const { x, y, width, height, right, bottom } =
        node.getBoundingClientRect();
      return { x, y, width, height, right, bottom };
    };
    const bank = shelf.querySelector(".archive-bank");
    const world = shelf.querySelector(".archive-world");
    const active = shelf.querySelector(".archive-volume[data-active=true]");
    return {
      window: [innerWidth, innerHeight],
      bank: rect(bank),
      caption: rect(shelf.querySelector(".archive-caption")),
      footer: rect(shelf.querySelector(".archive-pagination")),
      shelf: rect(shelf),
      scale: new DOMMatrix(getComputedStyle(world).transform).a,
      id: active?.getAttribute("data-media-id"),
      faces: Array.from(
        active?.querySelectorAll(".archive-face, .archive-top") || [],
        rect,
      ),
      volumes: shelf.querySelectorAll(".archive-volume").length,
      overflowX: shelf.scrollWidth - shelf.clientWidth,
      overflowY: shelf.scrollHeight - shelf.clientHeight,
      availableWidth:
        shelf.clientWidth -
        parseFloat(getComputedStyle(shelf).paddingLeft) -
        parseFloat(getComputedStyle(shelf).paddingRight),
      paddingTop: parseFloat(getComputedStyle(shelf).paddingTop),
    };
  });
}
async function settled(waitForMovement = true) {
  if (waitForMovement)
    await page.waitForFunction(
      () =>
        document.querySelector(".archive-shelf")?.dataset.moving === "false",
    );
  // Wait for the ResizeObserver measurement and its React render to agree.
  await page.waitForFunction(() => {
    const bank = document.querySelector(".archive-bank");
    const world = document.querySelector(".archive-world");
    if (!bank || !world) return false;
    const scale = new DOMMatrix(getComputedStyle(world).transform).a;
    return (
      Math.abs(parseFloat(world.style.width) * scale - bank.clientWidth) < 1
    );
  });
}
async function resize(width, height, waitForMovement = true) {
  await app.evaluate(
    ({ BrowserWindow }, [width, height]) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setMinimumSize(0, 0);
      win.setContentSize(width, height);
    },
    [width, height],
  );
  await page.waitForFunction(
    ([width, height]) => innerWidth === width && innerHeight === height,
    [width, height],
  );
  await settled(waitForMovement);
  return metrics();
}
function checkFit(value, { scroll = false } = {}) {
  assert.ok(value.overflowX <= 1, "shelf must not overflow horizontally");
  assert.ok(
    Math.abs(value.bank.width - value.availableWidth) <= 1,
    "bank fills available width",
  );
  for (const face of value.faces) {
    assert.ok(face.x >= value.bank.x - 1, "extracted book fits on the left");
    assert.ok(
      face.right <= value.bank.right + 1,
      "extracted book fits on the right",
    );
    assert.ok(face.y >= value.bank.y - 1, "extracted book fits at the top");
    assert.ok(
      face.bottom <= value.bank.bottom + 1,
      "extracted book fits at the bottom",
    );
  }
  assert.ok(
    value.caption.y >= value.bank.bottom - 1,
    "caption follows the bank",
  );
  if (!scroll) {
    assert.ok(value.overflowY <= 1, "normal windows fit without scrolling");
    assert.ok(
      value.footer.bottom <= value.shelf.bottom + 1,
      "pagination fits vertically",
    );
  }
}
async function showLibrary(id, index = 0, mode = "finite") {
  await page.evaluate(
    async ({ id, index, mode }) => {
      const result = await window.media.query({
        libraryId: id,
        type: "novel",
        sort: "name",
        browse: true,
        offset: index,
        limit: 1,
      });
      sessionStorage.setItem(
        "shelf-fit-restore",
        JSON.stringify({
          scope: { view: "library", libraryId: id, type: "novel" },
          memoryKey: `library:${id}`,
          memory: {
            layout: "archiveShelf",
            sort: "name",
            focusIndex: index,
            focusId: result.items[0]?.id,
            archiveShelfMode: mode,
          },
        }),
      );
    },
    { id, index, mode },
  );
  await page.reload();
  await page
    .locator(".archive-volume[data-active=true][data-media-id]")
    .waitFor();
  await settled();
}

try {
  app = await _electron.launch({
    executablePath: path.resolve("node_modules/electron/dist/electron.exe"),
    args: ["."],
    env,
    timeout: 30000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const restore = sessionStorage.getItem("shelf-fit-restore");
    if (!restore) return;
    sessionStorage.removeItem("shelf-fit-restore");
    const { scope, memoryKey, memory } = JSON.parse(restore);
    localStorage.setItem("last-browse", JSON.stringify(scope));
    localStorage.setItem("last-normal-browse", JSON.stringify(scope));
    localStorage.setItem("layout:type:novel", "archiveShelf");
    localStorage.setItem("layout:type:comic", "archiveShelf");
    if (memoryKey)
      localStorage.setItem(`browse:${memoryKey}`, JSON.stringify(memory));
  });
  await page.waitForFunction(() => !!window.media);
  await page.evaluate(async () =>
    window.media.saveSettings({
      ...(await window.media.settings()),
      reducedMotion: true,
      navigationPosition: "right",
      navigationAutoHide: true,
    }),
  );
  async function createLibrary(count, name) {
    const root = path.join(directory, name);
    await fs.mkdir(root);
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        fs.writeFile(
          path.join(
            root,
            `${String(index).padStart(3, "0")} ${
              index === 30
                ? "这是一个很长的书籍标题用于检查放大后标题换行与操作按钮的可见性"
                : "窗口自适应档案"
            }.txt`,
          ),
          "第一章\n" + "用于检查窗口自适应的本地小说正文。\n".repeat(60),
        ),
      ),
    );
    await app.evaluate(({ dialog }, root) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [root],
      });
    }, root);
    const id = await page.evaluate(async (name) => {
      const lib = await window.media.createLibrary({
        name,
        type: "novel",
        roots: await window.media.chooseFolders(),
      });
      await window.media.scan(lib.id);
      return lib.id;
    }, name);
    await page.waitForFunction(
      async ({ id, count }) =>
        (await window.media.libraries()).find((lib) => lib.id === id)?.count ===
        count,
      { id, count },
    );
    return id;
  }
  const library = await createLibrary(80, "responsive-books");
  const singleton = await createLibrary(1, "single-book");
  await showLibrary(library, 30);
  const active = (await metrics()).id;
  const sizes = [
    [1000, 680],
    [1440, 900],
    [1920, 1080],
    [3440, 1440],
  ];
  for (const [width, height] of sizes) {
    const value = await resize(width, height);
    checkFit(value);
    assert.equal(value.id, active, "resizing preserves the selected book");
    assert.ok(
      value.volumes < 100,
      "only visible books and a buffer are mounted",
    );
    await page.screenshot({
      path: path.join(artifacts, `local-${width}x${height}.png`),
    });
    results.push({
      size: [width, height],
      scale: value.scale,
      bank: value.bank,
    });
  }
  const narrow = await resize(1440, 900);
  const wide = await resize(1920, 900);
  assert.ok(
    wide.volumes > narrow.volumes,
    "a wider window shows more neighbours",
  );
  assert.ok(
    Math.abs(wide.scale - narrow.scale) < 0.01,
    "width alone does not enlarge books",
  );
  const tall = await resize(1920, 1440);
  assert.ok(tall.scale > wide.scale, "a taller window enlarges books");
  assert.ok(tall.scale > 1.5, "large windows exceed the old scale cap");
  for (const [width, height] of [
    [1600, 1000],
    [1700, 1050],
    [1800, 1100],
    [1920, 1080],
  ]) {
    checkFit(await resize(width, height));
    assert.equal((await metrics()).id, active);
  }

  await page.keyboard.press("ArrowRight");
  await settled();
  assert.notEqual((await metrics()).id, active);
  await page.keyboard.press("ArrowLeft");
  await settled();
  assert.equal((await metrics()).id, active);
  await page
    .locator(".archive-volume[data-active=true] .archive-front")
    .click({ button: "right" });
  await page.locator(".media-context-menu").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".archive-open").click();
  await page.locator(".reader").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".reader").waitFor({ state: "detached" });
  await settled();

  const beforeDrag = await metrics();
  const x = beforeDrag.bank.x + beforeDrag.bank.width * 0.5;
  const y = beforeDrag.bank.y + beforeDrag.bank.height * 0.6;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 90, y, { steps: 10 });
  const dragged = (await metrics()).id;
  await resize(1920, 1160, false);
  assert.equal(
    (await metrics()).id,
    dragged,
    "resize during drag preserves selection",
  );
  await page.mouse.move(x - 90, y);
  assert.equal(
    (await metrics()).id,
    dragged,
    "stationary pointer does not jump after resize",
  );
  await page.mouse.up();
  await settled();
  const beforeWheel = (await metrics()).id;
  await page.locator(".archive-bank").hover();
  await page.mouse.wheel(150, 0);
  await page.waitForFunction(
    (id) =>
      document.querySelector(".archive-volume[data-active=true]")?.dataset
        .mediaId !== id,
    beforeWheel,
  );
  await settled();

  await showLibrary(library, 0);
  assert.equal(
    await page
      .getByRole("button", { name: "上一份档案", exact: true })
      .isDisabled(),
    true,
  );
  await page
    .getByRole("button", { name: "切换为无限书架", exact: true })
    .click();
  await page.keyboard.press("ArrowLeft");
  await settled();
  assert.equal(
    await page
      .locator(".archive-volume[data-active=true]")
      .getAttribute("data-index"),
    "79",
  );
  await showLibrary(singleton);
  checkFit(await resize(1000, 680));
  assert.equal(await page.locator(".archive-volume").count(), 1);

  await showLibrary(library, 30);
  const short = await resize(1000, 380);
  checkFit(short, { scroll: true });
  assert.ok(
    short.overflowY > 0,
    "short windows keep a readable bank and scroll",
  );
  await page.locator(".archive-bank").hover();
  await page.mouse.wheel(0, 500);
  await page.waitForFunction(
    () => document.querySelector(".archive-shelf").scrollTop > 0,
  );
  await page.locator(".archive-pagination").scrollIntoViewIfNeeded();
  assert.ok(
    (await metrics()).footer.bottom <= (await metrics()).shelf.bottom + 1,
  );

  // Downloads in both reading hubs use this same shelf inside a toolbar layout.
  await app.evaluate(({ ipcMain }) => {
    const cover =
      "data:image/svg+xml," +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="440"><rect width="300" height="440" fill="#52695e"/><circle cx="180" cy="145" r="80" fill="#d5ccb0"/><path d="M0 440V280L150 210L300 360V440" fill="#293d3a"/></svg>',
      );
    for (const kind of ["comic", "novel"]) {
      ipcMain.removeHandler(`${kind}:call`);
      ipcMain.handle(`${kind}:call`, async (_event, method, args = []) => {
        if (method === "sources")
          return [
            {
              id: "shelf-fixture",
              name: "自适应书架演示源",
              enabled: true,
              logged: false,
              url: "https://example.org",
              settings: {},
              settingValues: {},
              explore: [],
              capabilities: {
                search: true,
                latest: true,
                popular: true,
                login: [],
              },
            },
          ];
        if (method === "getDownloadConcurrency") return 1;
        if (method === "downloadDirectory") return "/fixture";
        if (method === "library" && args[0] === "downloads")
          return Array.from({ length: 35 }, (_, index) => ({
            sourceId: "shelf-fixture",
            [kind === "comic" ? "comicId" : "novelId"]: String(index),
            title: `自适应${kind === "comic" ? "漫画" : "小说"}书架 · 第 ${index + 1} 卷`,
            cover,
          }));
        return [];
      });
    }
  });
  await resize(1920, 1080);
  await page.evaluate(async () => {
    await window.media.saveSettings({
      ...(await window.media.settings()),
      navigationPosition: "top",
    });
    sessionStorage.setItem(
      "shelf-fit-restore",
      JSON.stringify({
        scope: { view: "novel", type: "novel", section: "downloads" },
      }),
    );
  });
  await page.reload();
  for (const kind of ["novel", "comic"]) {
    if (kind === "comic") {
      await page.locator(".chrome-edge-top").hover();
      await page
        .getByRole("button", { name: "浏览漫画", exact: true })
        .first()
        .click();
      await page.mouse.move(20, 400);
      await page
        .getByRole("navigation", { name: "漫画页面", exact: true })
        .getByRole("button", { name: "已下载", exact: true })
        .click();
    }
    await page
      .locator(".online-layout .archive-volume[data-active=true]")
      .waitFor();
    await settled();
    for (const [width, height] of [
      [1000, 680],
      [1920, 1080],
      [3440, 1440],
    ]) {
      const value = await resize(width, height);
      checkFit(value);
      assert.equal(
        value.paddingTop,
        12,
        "embedded shelves avoid duplicate navigation padding",
      );
      await page.screenshot({
        path: path.join(artifacts, `${kind}-${width}x${height}.png`),
      });
    }
    await page
      .locator(".archive-volume[data-active=true] .archive-front")
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "复制标题", exact: true }).click();
    const title = await page.locator(".archive-open strong").innerText();
    assert.equal(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
      title,
    );
  }
  await page.evaluate(async () =>
    window.media.saveSettings({
      ...(await window.media.settings()),
      reducedMotion: false,
    }),
  );
  await showLibrary(library, 30);
  await page.getByRole("button", { name: "下一份档案", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".archive-shelf").dataset.moving === "true",
  );
  checkFit(await resize(1440, 900));
  assert.equal(
    await page
      .locator(".archive-volume[data-active=true]")
      .getAttribute("data-index"),
    "31",
    "resizing during animation preserves its destination",
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const reduced = await page
    .locator(".archive-shelf")
    .evaluate(async (shelf) => {
      const states = [];
      const observer = new MutationObserver(() =>
        states.push(shelf.dataset.moving),
      );
      observer.observe(shelf, {
        attributes: true,
        attributeFilter: ["data-moving"],
      });
      shelf.querySelector('[aria-label="下一份档案"]').click();
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
      observer.disconnect();
      return {
        states,
        index: shelf.querySelector(".archive-volume[data-active=true]").dataset
          .index,
      };
    });
  assert.equal(reduced.index, "32");
  assert.ok(
    !reduced.states.includes("true"),
    "system reduced motion skips animation",
  );
  checkFit(await metrics());
  assert.deepEqual(errors, []);
  await fs.writeFile(
    path.join(artifacts, "results.json"),
    JSON.stringify(results, null, 2),
  );
  console.log(
    JSON.stringify({
      passed: [
        "four window sizes and continuous resize preserve selection",
        "width adds neighbours; height enlarges books beyond the old cap",
        "click, keyboard, drag, resize during drag, wheel and context menu",
        "finite/infinite shelves, singleton, long titles, short-window scrolling",
        "comic and novel downloads, embedded navigation spacing, title copy and reduced motion",
      ],
      artifacts,
    }),
  );
} catch (error) {
  if (page) {
    console.error(
      await metrics().catch(() => page.locator("body").innerText()),
    );
    await page
      .screenshot({ path: path.join(artifacts, "failure.png") })
      .catch(() => {});
  }
  throw error;
} finally {
  if (app) await app.close();
}
