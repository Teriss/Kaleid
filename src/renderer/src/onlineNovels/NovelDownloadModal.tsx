import { useQueryClient } from "@tanstack/react-query";
import type { DownloadQueueGroup } from "../ReadingHub";
import { DownloadQueueModal } from "../ReadingHub";
import { act, useApp } from "../store";
import {
  novelDownloadConcurrencyQueryKey,
  useNovelDownloadConcurrencyQuery,
} from "./queries";
import { api } from "./shared";

export default function NovelDownloadModal({
  groups,
  close,
}: {
  groups: DownloadQueueGroup[];
  close(): void;
}) {
  const queryClient = useQueryClient();
  const { data: concurrency = 1 } = useNovelDownloadConcurrencyQuery();

  return (
    <DownloadQueueModal
      title="下载队列"
      groups={groups}
      retryAll={() =>
        void act(async () => {
          const count = await api().retryFailed();
          useApp.getState().notify(`已重新排队 ${count} 个失败章节`);
        })
      }
      concurrency={concurrency}
      onConcurrencyChange={(value) =>
        void act(async () => {
          const next = await api().setDownloadConcurrency(value);
          queryClient.setQueryData(novelDownloadConcurrencyQueryKey(), next);
        })
      }
      retry={(taskIds) =>
        void act(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "resume"))),
        )
      }
      close={close}
      pause={(taskIds) =>
        void act(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "pause"))),
        )
      }
      resume={(taskIds) =>
        void act(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "resume"))),
        )
      }
      cancel={(taskIds) =>
        void act(() =>
          Promise.all(taskIds.map((id) => api().downloadAction(id, "cancel"))),
        )
      }
    />
  );
}
