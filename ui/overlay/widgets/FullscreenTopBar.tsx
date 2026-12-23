import { useEffect, useState } from 'preact/hooks';
import type { BanBondView, LiveStatus, OverlayRuntimeStatus, SimViewState, ViewState } from '@shared/types';
import { resolveCompanionStatus, resolveFullscreenTopBarMode } from '@shared/phase-layout';
import { AssistBalanceWidget, RoundStacksWidget } from '@shared/LiveRailWidgets';
import { BanSinglePopover, InlineBanChipsWidget, hasPagerShop3Access } from '@shared/BanPoolWidgets';

interface Props {
  open: boolean;
  dimmed?: boolean;
  listening: boolean;
  livePhase?: LiveStatus['phase'] | null;
  state: ViewState | null;
  sim: SimViewState | null;
  status: OverlayRuntimeStatus;
  panelOpacity: number | null;
  assetsBase: string;
  onToggleOpen: () => void;
  onClose: () => void;
  onToggleUnlock: () => void;
  onSetCalibrating: (on: boolean) => void;
  onChangePanelOpacity: (next: number | null) => void;
  onResetLayout: () => void;
  onRerunSim: () => void;
}

/**
 * 全屏模式方案 B：顶隙隐藏拉片 → 下拉虚拟侧栏。
 * - 常态贴屏幕顶边「盟约圆盘右侧 ↔ 倒计时电视左侧」的纯空黑崖区（x: 75.8%, y: 0%），
 *   绝不遮挡盟约圆、倒计时、技能头像与右下刷新/冻结键，且无多显示器左右边缘滑出问题。
 * - 鼠标移入或按 F10 向下展开同款精简虚拟侧栏（解锁 / 重算 + 本回合叠层 + 协防与血量可视化）；
 *   鼠标移回游戏区自动收回，且外围游戏画面全程保持点击穿透。
 * - 进入布局编辑（解锁）或 4 角校准时，自动收起长抽屉并切为贴顶单行极简操作条（高约 31px），
 *   绝不遮挡棋盘右上校准点位与右侧挂件拖拽区。
 */
export function FullscreenTopBar({
  open,
  dimmed = false,
  listening,
  livePhase,
  state,
  sim,
  status,
  panelOpacity,
  assetsBase,
  onToggleOpen,
  onClose,
  onToggleUnlock,
  onSetCalibrating,
  onChangePanelOpacity,
  onResetLayout,
  onRerunSim,
}: Props) {
  const [hoveredBond, setHoveredBond] = useState<BanBondView | null>(null);
  const opacityPct = panelOpacity == null ? 85 : Math.round(Math.max(0, Math.min(1, panelOpacity)) * 100);
  const isPrematch = state?.phase === 'prematch' && (!state.round || state.round <= 0);
  const badge = resolveCompanionStatus(state, listening, livePhase);
  const dotCls = badge.dot === 'idle' ? '' : badge.dot;
  const simRunning = sim?.status === 'running';
  const showInGameBan = Boolean(!isPrematch && state?.banPool?.bonds?.length);
  const mode = resolveFullscreenTopBarMode({
    drawerOpen: open,
    unlocked: status.unlocked,
    calibrating: status.calibrating,
  });
  const showFullDrawer = mode === 'drawer';

  useEffect(() => {
    if (!showFullDrawer || !showInGameBan) {
      setHoveredBond(null);
    }
  }, [showFullDrawer, showInGameBan]);

  // 同步当前帧中的最新对象（防止切局后残留旧引用）
  const activePopoverBond =
    showFullDrawer && showInGameBan && hoveredBond
      ? state?.banPool?.bonds.find((b) => b.id === hoveredBond.id && b.survivors.length > 0) ?? null
      : null;

  return (
    <div
      class="ov-top-bar-root"
      onMouseLeave={() => setHoveredBond(null)}
    >
      {activePopoverBond && (
        <BanSinglePopover
          bond={activePopoverBond}
          assetsBase={assetsBase}
          onMouseEnter={() => setHoveredBond(activePopoverBond)}
          onMouseLeave={() => setHoveredBond(null)}
        />
      )}

      {mode === 'calib_bar' || mode === 'edit_bar' ? (
        <div
          class={`ov-top-edit-bar ${mode === 'calib_bar' ? 'is-calibrating' : ''} ${dimmed ? 'is-dimmed' : ''}`}
          data-interactive-surface="1"
          data-top-drawer-zone="1"
        >
          <span class="ov-top-edit-tag">
            <span class={`ov-top-dot ${mode === 'calib_bar' ? 'live' : 'waiting'}`} />
            <span>{mode === 'calib_bar' ? '4角校准' : '界面编辑'}</span>
          </span>
          {mode === 'edit_bar' && (
            <label
              class="ov-top-opacity"
              data-direct-click="1"
              onMouseDown={(e) => e.stopPropagation()}
              onDblClick={() => onChangePanelOpacity(null)}
              title="拖动实时调节悬浮窗底色不透明度（0–100%），双击恢复默认"
            >
              <span>底色</span>
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={opacityPct}
                aria-label="悬浮窗底色不透明度"
                data-direct-click="1"
                onInput={(e) => {
                  const raw = Number((e.currentTarget as HTMLInputElement).value);
                  if (Number.isFinite(raw)) onChangePanelOpacity(Math.round(Math.max(0, Math.min(100, raw))) / 100);
                }}
              />
              <span class="mono ov-top-opacity-val">{panelOpacity == null ? '默认' : `${opacityPct}%`}</span>
            </label>
          )}
          <button
            type="button"
            class={`ov-top-edit-btn ${mode === 'calib_bar' ? 'is-calib-done' : ''}`}
            data-direct-click="1"
            onClick={() => onSetCalibrating(mode !== 'calib_bar')}
            title={mode === 'calib_bar' ? '退出 4 角校准（保留当前校准结果）' : '拖动棋盘 4 个角点校准敌情路线投影'}
          >
            {mode === 'calib_bar' ? '完成校准' : '4角校准'}
          </button>
          <button
            type="button"
            class="ov-top-edit-btn"
            data-direct-click="1"
            onClick={onResetLayout}
            title="恢复所有挂件与棋盘默认位置"
          >
            重置布局
          </button>
          <button
            type="button"
            class="ov-top-edit-btn is-lock"
            data-direct-click="1"
            onClick={onClose}
            title="完成编辑并恢复游戏穿透（F9 / Esc）"
          >
            ✓ 完成
          </button>
        </div>
      ) : mode === 'tab' ? (
        <button
          type="button"
          class={`ov-top-tab ${status.widgetsHidden ? 'is-muted' : ''}`}
          data-direct-click="1"
          data-interactive-surface="1"
          data-top-drawer-zone="1"
          onClick={onToggleOpen}
          title="移入或按 F10 展开全屏控制与战况栏"
        >
          <span class={`ov-top-dot ${dotCls}`} />
          <span class="mono">
            {status.widgetsHidden ? '隐屏 · 恢复' : badge.tabLabel}
          </span>
          <span class="ov-top-caret">▾</span>
        </button>
      ) : (
        <div
          class="ov-top-drawer"
          data-interactive-surface="1"
          data-top-drawer-zone="1"
        >
          <div class="ov-top-drawer-head">
            <span class="ov-top-drawer-brand">
              <span class={`ov-top-dot ${dotCls}`} />
              <strong class="mono">{badge.drawerTitle}</strong>
              <span>{badge.drawerSub}</span>
            </span>
            <button
              type="button"
              class="ov-top-close"
              data-direct-click="1"
              onClick={onClose}
              title="收起控制栏（F10 / Esc）"
            >
              收起 ▴
            </button>
          </div>

          <div class="ov-top-actions">
            <button
              type="button"
              class="ov-top-btn"
              onClick={onToggleUnlock}
              title="进入界面编辑与 4 角校准（F9）"
            >
              ✎ 界面编辑
            </button>
            <button
              type="button"
              class={`ov-top-btn ${simRunning ? 'busy' : ''}`}
              onClick={onRerunSim}
              title="追加采样重算当前波次推演"
            >
              {simRunning ? '↻ 推演中' : '↻ 重算'}
            </button>
          </div>

          <div class="ov-top-drawer-body">
            {showInGameBan && (
              <InlineBanChipsWidget
                pool={state?.banPool ?? null}
                shopLevel={state?.term}
                ownedNames={new Set([...(state?.board ?? []), ...(state?.bench ?? [])].map(u => u.n))}
                allowPagerShop3={hasPagerShop3Access(state)}
                assetsBase={assetsBase}
                mode="hover-popover"
                activeBondId={activePopoverBond?.id ?? null}
                onSelectBond={setHoveredBond}
                disableTooltips={true}
              />
            )}
            <RoundStacksWidget state={state} assetsBase={assetsBase} />
            <AssistBalanceWidget state={state} />
          </div>

          <div class="ov-top-hotkey-hint">F10 展开/收起 · F9 编辑 · Esc 关闭</div>
        </div>
      )}
    </div>
  );
}
