// Type isolation at the vendored boundary; upstream remains pinned, locally
// patched only at the transport/session seams documented in ADAPTATIONS.md.
let loading;
export function runtime() {
  if (!loading) {
    window.electron = {
      fetchLyricProxy: async (url, init) => {
        const answer = await window.music.proxy(url, init);
        return {
          ...answer,
          ok: answer.status >= 200 && answer.status < 300,
          statusText: "",
        };
      },
      getNeteasePort: async () => 1,
      getQqPort: async () => 2,
      getNeteaseApiStatus: async () => ({ status: "running", port: 1 }),
      getQqApiStatus: async () => ({ status: "running", port: 2 }),
      ytmRequest: (op, params) => window.music.request("ytm", op, params),
    };
    loading = Promise.all([
      import("../../../../vendor/folia/src/services/onlineMusic/providerRegistry"),
      import("../../../../vendor/folia/src/services/onlineMusic/providerStorage"),
      window.music
        ?.authSessions?.()
        .catch(() => ({ netease: false, qq: false })) ??
        Promise.resolve({ netease: false, qq: false }),
    ]).then(([registry, storage, sessions]) => {
      for (const providerId of ["netease", "qq"]) {
        if (
          sessions?.[providerId] &&
          !storage.readProviderSessionValue(providerId, "cookie")
        ) {
          storage.writeProviderSessionValue(
            providerId,
            "cookie",
            "main-process-session",
          );
        }
      }
      return {
        list: registry.listOnlineMusicProviders,
        provider: registry.requireOnlineMusicProvider,
        register: registry.registerOnlineMusicProvider,
        unregister: registry.unregisterOnlineMusicProvider,
      };
    });
  }
  return loading;
}
