import { watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isWithin, normalized } from "../core";
import type { LibraryDbContext } from "./db";
import type { ScannerService } from "./scanner";

export function createWatcherService(
  ctx: LibraryDbContext,
  scanner: ScannerService,
) {
  const watcherHandles = new Map<string, FSWatcher>();

  function scheduleLibraryScan(libraryId: string, changedPath?: string) {
    if (changedPath) {
      const paths = scanner.pendingDirtyPaths.get(libraryId) ?? new Set<string>();
      if (paths.size < 512) paths.add(normalized(changedPath));
      else {
        paths.clear();
        for (const root of ctx.library(libraryId).roots)
          paths.add(normalized(root));
      }
      scanner.pendingDirtyPaths.set(libraryId, paths);
    }
    const previous = scanner.watcherTimers.get(libraryId);
    if (previous) clearTimeout(previous);
    if (scanner.activeScans.has(libraryId)) {
      scanner.pendingRescans.add(libraryId);
      return;
    }
    const timer = setTimeout(() => {
      scanner.watcherTimers.delete(libraryId);
      void scanner.scan(libraryId, "background");
    }, 750);
    timer.unref();
    scanner.watcherTimers.set(libraryId, timer);
  }

  async function refreshWatchers() {
    const candidates = ctx
      .libraries()
      .flatMap((entry) => entry.roots)
      .map((root) => normalized(root))
      .filter((root, index, all) => all.indexOf(root) === index)
      .sort((a, b) => a.length - b.length);
    const roots = candidates.filter(
      (root) =>
        !candidates.some((parent) => parent !== root && isWithin(parent, root)),
    );
    for (const [root, watcher] of watcherHandles) {
      if (roots.includes(root)) continue;
      watcher.close();
      watcherHandles.delete(root);
    }
    for (const root of roots) {
      if (watcherHandles.has(root)) continue;
      try {
        const stat = await fs.stat(root);
        if (!stat.isDirectory()) continue;
        const watcher = watch(root, { recursive: true }, (_event, filename) => {
          const changed = filename
            ? normalized(path.resolve(root, filename.toString()))
            : root;
          for (const entry of ctx.libraries())
            if (
              entry.roots.some(
                (source) =>
                  isWithin(source, changed) || isWithin(changed, source),
              )
            )
              scheduleLibraryScan(entry.id, changed);
        });
        watcher.on("error", () => {
          watcher.close();
          watcherHandles.delete(root);
        });
        watcherHandles.set(root, watcher);
      } catch {
        // An offline or inaccessible source remains indexed until a later reconcile.
      }
    }
  }

  scanner.setWatcherRefresher(refreshWatchers);

  let lastReconcile = 0;
  let reconcileJob: Promise<void> | null = null;

  function reconcileAll() {
    if (reconcileJob) return reconcileJob;
    if (Date.now() - lastReconcile < 60000) return Promise.resolve();
    lastReconcile = Date.now();
    reconcileJob = (async () => {
      await refreshWatchers();
      for (const entry of ctx.libraries())
        await scanner.scan(entry.id, "background");
    })().finally(() => {
      reconcileJob = null;
    });
    return reconcileJob;
  }

  return { refreshWatchers, reconcileAll };
}
