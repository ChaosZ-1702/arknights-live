import { useEffect, useState } from 'preact/hooks';
import type { LiveStatus, OverlayPreferences, OverlayRuntimeStatus, RailBridgeApi, SimViewState, ViewState } from '@shared/types';
import { resolveCompanionStatus } from '@shared/phase-layout';
import { AssistBalanceWidget, RoundStacksWidget } from '@shared/LiveRailWidgets';
import { InlineBanChipsWidget, hasPagerShop3Access } from '@shared/BanPoolWidgets';

declare global {
  interface Window {
    railApi?: RailBridgeApi;
  }
}

export function RailApp() {
  const api = window.railApi;
  const assetsBase = api?.assetsBase || '../../../assets';
  const [state, setState] = useState<ViewState | null>(null);
  const [listening, setListening] = useState(false);
  const [livePhase, setLivePhase] = useState<LiveStatus['phase'] | null>(null);
  const [sim, setSim] = useState<SimViewState | null>(null);
  const [status, setStatus] = useState<OverlayRuntimeStatus | null>(null);
  const [prefs, setPrefs] = useState<OverlayPreferences | null>(null);

  useEffect(() => {
    if (!api) return;
    const unsubs = [
      api.onFrame((p) => {
        setState(p.state);
        setListening(Boolean(p.listening));
        setLivePhase(p.live?.phase ?? null);
      }),
      api.onSimState((s) => setSim(s)),
      api.onStatus((st) => setStatus(st)),
      api.onPreferences((p) => setPrefs(p)),
    ];
    void api.getPreferences?.().then((p) => {
      if (p) setPrefs(p);
    });
    void api.ready();
    return () => {
      unsubs.forEach((u) => u());
    };
  }, [api]);

  const panelOpacity = prefs?.panelOpacity ?? null;
  const opacityPct = panelOpacity == null ? 85 : Math.round(Math.max(0, Math.min(1, panelOpacity)) * 100);
  const handlePanelOpacityChange = (next: number | null) => {
    setPrefs((prev) => (prev ? { ...prev, panelOpacity: next } : prev));
    void api?.setPreferences?.({ panelOpacity: next });
  };

  const unlocked = Boolean(status?.unlocked);
  const calibrating = Boolean(status?.calibrating);
  const simRunning = sim?.status === 'running';
  const isPrematch = state?.phase === 'prematch' && (!state.round || state.round <= 0);
  const showInGameBan = Boolean(!isPrematch && state?.banPool?.bonds?.length);
  const badge = resolveCompanionStatus(state, listening, livePhase);
  const dotCls = badge.dot === 'idle' ? '' : badge.dot;

  return (
    <div class="rail-shell">
      <div class="rail-head">
        <span class="rail-status">
          <span class={`rail-dot ${dotCls}`} />
          <strong>{badge.railLabel}</strong>
        </span>
        <span class="mono rail-round">{badge.railRound}</span>
      </div>

      {/* 窗口化对局仅保留最高频 2 个动作：界面编辑 + 重算 */}
      <div class="rail-actions">
        <button
          class={`rail-btn ${unlocked ? 'active' : ''}`}
          title={unlocked ? '完成编辑并恢复游戏穿透（F9 / Esc）' : '进入界面编辑与 4 角校准（F9）'}
          onClick={() => {
            void api?.toggleUnlock();
          }}
        >
          {unlocked ? '✓ 完成' : '✎ 界面编辑'}
        </button>
        <button
          class={`rail-btn ${simRunning ? 'busy' : ''}`}
          onClick={() => {
            void api?.simRun({ force: true });
          }}
        >
          {simRunning ? '↻ 推演中' : '↻ 重算'}
        </button>
      </div>

      {/* 仅在解锁布局态时，侧栏内联提供极简校准/重置/底色不透明度入口，不再在游戏下方弹出大排按钮 */}
      {unlocked && (
        <div class="rail-edit-panel">
          <div class="rail-edit-row">
            <button
              class={`rail-sub-btn ${calibrating ? 'active' : ''}`}
              onClick={() => {
                void api?.setCalibrating?.(!calibrating);
              }}
            >
              {calibrating ? '完成校准' : '4角校准'}
            </button>
            <button
              class="rail-sub-btn"
              onClick={() => {
                void api?.resetLayout?.();
              }}
            >
              重置布局
            </button>
          </div>
          <label
            class="rail-opacity-row"
            onDblClick={() => handlePanelOpacityChange(null)}
            title="拖动实时调节游戏内悬浮窗底色不透明度（0–100%），双击恢复默认"
          >
            <span class="rail-opacity-label">底色</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={opacityPct}
              aria-label="悬浮窗底色不透明度"
              onInput={(e) => {
                const raw = Number((e.currentTarget as HTMLInputElement).value);
                if (Number.isFinite(raw)) handlePanelOpacityChange(Math.round(Math.max(0, Math.min(100, raw))) / 100);
              }}
            />
            <span class="mono rail-opacity-val">{panelOpacity == null ? '默认' : `${opacityPct}%`}</span>
          </label>
        </div>
      )}

      <div class="rail-body">
        {/* 战中极简 Ban 位胶囊（点击单条展开剩余干员，不弹大窗，禁用原生悬浮提示） */}
        {showInGameBan && (
          <InlineBanChipsWidget
            pool={state?.banPool ?? null}
            shopLevel={state?.term}
            ownedNames={new Set([...(state?.board ?? []), ...(state?.bench ?? [])].map(u => u.n))}
            allowPagerShop3={hasPagerShop3Access(state)}
            assetsBase={assetsBase}
            mode="inline-expand"
            disableTooltips={true}
          />
        )}

        {/* 本回合新增叠层 */}
        <RoundStacksWidget state={state} assetsBase={assetsBase} disableTooltips={true} />

        {/* 整局协防与血量可视化（左漏 · 右救） */}
        <AssistBalanceWidget state={state} disableTooltips={true} />
      </div>

      <div class="rail-foot">{simRunning ? '推演计算中…' : 'F9 编辑 · ` 展开/收起'}</div>
    </div>
  );
}
