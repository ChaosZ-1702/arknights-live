import type { UpdateState } from '../../../src/main/updater';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 1 : 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

export interface UpdateBarProps {
  state: UpdateState | null;
  dismissedVersion: string;
  applyError: string;
  onDownload: () => void;
  onCancel: () => void;
  onApply: () => void;
  onOpenUrl: (url: string) => void;
  onDismiss: (version: string) => void;
}

/** 顶栏下方非侵入式增量更新提示条；仅在有可用更新、下载中、就绪或需完整包时出现。 */
export function UpdateBar({
  state,
  dismissedVersion,
  applyError,
  onDownload,
  onCancel,
  onApply,
  onOpenUrl,
  onDismiss,
}: UpdateBarProps) {
  if (!state) return null;
  const { status, latestVersion } = state;
  const visible =
    status === 'available' ||
    status === 'downloading' ||
    status === 'ready' ||
    status === 'full-required' ||
    status === 'applying';
  if (!visible) return null;
  if (
    (status === 'available' || status === 'ready' || status === 'full-required') &&
    latestVersion &&
    dismissedVersion === latestVersion
  ) {
    return null;
  }

  const verText = latestVersion ? `v${latestVersion}` : '新版本';
  const notesTitle = state.releaseNotes.length ? state.releaseNotes.join('\n') : undefined;
  const firstNote = state.releaseNotes[0] || '';
  const sizeHint =
    state.bytesTotal > 0
      ? formatBytes(state.bytesTotal)
      : state.filesTotal > 0
        ? `${state.filesTotal} 个文件`
        : '';

  return (
    <div class={`st-update-bar is-${status}`} role="status">
      <div class="st-update-bar-main" title={notesTitle}>
        <span class="st-update-dot" />
        {status === 'available' && (
          <>
            <strong>发现新版本 {verText}</strong>
            {sizeHint && <span class="st-update-meta">增量 {sizeHint}</span>}
            {firstNote && <span class="st-update-note">{firstNote}</span>}
          </>
        )}
        {status === 'downloading' && (
          <>
            <strong>正在下载 {verText}</strong>
            <div class="st-update-progress" aria-hidden="true">
              <div class="st-update-progress-fill" style={{ width: `${Math.max(2, Math.min(100, state.percent))}%` }} />
            </div>
            <span class="st-update-meta mono">
              {state.percent}%
              {state.bytesTotal > 0 ? ` · ${formatBytes(state.bytesDone)} / ${formatBytes(state.bytesTotal)}` : ''}
              {state.activeSourceLabel ? ` · ${state.activeSourceLabel}` : ''}
            </span>
          </>
        )}
        {status === 'ready' && (
          <>
            <strong>{verText} 更新已就绪</strong>
            <span class="st-update-note">
              {applyError || state.deferredReason || '重启后自动完成增量替换，个人对局记录与配置不会丢失'}
            </span>
          </>
        )}
        {status === 'full-required' && (
          <>
            <strong>{verText} 需要下载完整便携包</strong>
            <span class="st-update-note">{state.fullRequiredReason || '运行时底座升级，请下载新版完整压缩包'}</span>
          </>
        )}
        {status === 'applying' && (
          <>
            <strong>正在启动更新程序并退出…</strong>
            <span class="st-update-note">替换完成后将自动重新打开 Arknights Live</span>
          </>
        )}
      </div>

      <div class="st-update-bar-actions">
        {status === 'available' && (
          <>
            <button type="button" class="st-update-btn primary" onClick={onDownload}>
              立即更新
            </button>
            {latestVersion && (
              <button type="button" class="st-update-btn" onClick={() => onDismiss(latestVersion)}>
                稍后
              </button>
            )}
          </>
        )}
        {status === 'downloading' && (
          <button type="button" class="st-update-btn" onClick={onCancel}>
            取消
          </button>
        )}
        {status === 'ready' && (
          <>
            <button type="button" class="st-update-btn primary" onClick={onApply}>
              重启并更新
            </button>
            {latestVersion && (
              <button type="button" class="st-update-btn" onClick={() => onDismiss(latestVersion)}>
                稍后
              </button>
            )}
          </>
        )}
        {status === 'full-required' && (
          <>
            {state.portableZip?.url && (
              <button type="button" class="st-update-btn primary" onClick={() => onOpenUrl(state.portableZip!.url)}>
                国内高速下载 ↗
              </button>
            )}
            {state.portableZip?.fallbackUrl && (
              <button
                type="button"
                class="st-update-btn"
                onClick={() => onOpenUrl(state.portableZip!.fallbackUrl!)}
              >
                GitHub ↗
              </button>
            )}
            {latestVersion && (
              <button type="button" class="st-update-btn" onClick={() => onDismiss(latestVersion)}>
                稍后
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
