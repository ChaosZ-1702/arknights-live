import { useEffect, useState } from 'preact/hooks';
import type { BanBondView, LiveStatus, OverlayRuntimeStatus, SimViewState, ViewState } from '@shared/types';
import { resolveCompanionStatus } from '@shared/phase-layout';
import { AssistBalanceWidget, RoundStacksWidget } from '@shared/LiveRailWidgets';
import { BanSinglePopover, InlineBanChipsWidget, hasPagerShop3Access } from '@shared/BanPoolWidgets';

interface Props {
  open: boolean;
  listening: boolean;
  livePhase?: LiveStatus['phase'] | null;
  state: ViewState | null;
  sim: SimViewState | null;
  status: OverlayRuntimeStatus;
  assetsBase: string;
  onToggleOpen: () => void;
  onClose: () => void;
  onToggleUnlock: () => void;
  onSetCalibrating: (on: boolean) => void;
  onResetLayout: () => void;
  onRerunSim: () => void;
}

/**
 * 全屏模式方案 B：顶隙隐藏拉片 → 下拉虚拟侧栏。
 * - 常态贴屏幕顶边「盟约圆盘右侧 ↔ 倒计时电视左侧」的纯空黑崖区（x: 75.8%, y: 0%），
 *   绝不遮挡盟约圆、倒计时、技能头像与右下刷新/冻结键，且无多显示器左右边缘滑出问题。
 * - 鼠标移入或按 F10 向下展开同款精简虚拟侧栏（解锁 / 重算 + 本回合叠层 + 协防与血量可视化 + 隐屏 / 主控窗）；
 *   鼠标移回游戏区自动收回，且外围游戏画面全程保持点击穿透。
 */
export function FullscreenTopBar({
  open,
  listening,
  livePhase,
  state,
  sim,
  status,
  assetsBase,
  onToggleOpen,
  onClose,
  onToggleUnlock,
  onSetCalibrating,
  onResetLayout,
  onRerunSim,
}: Props) {
  const [hoveredBond, setHoveredBond] = useState<BanBondView | null>(null);
  const isPrematch = state?.phase === 'prematch' && (!state.round || state.round <= 0);
  const badge = resolveCompanionStatus(state, listening, livePhase);
  const dotCls = badge.dot === 'idle' ? '' : badge.dot;
  const simRunning = sim?.status === 'running';
  const showInGameBan = Boolean(!isPrematch && state?.banPool?.bonds?.length);

  useEffect(() => {
    if (!open || !showInGameBan) {
      setHoveredBond(null);
    }
  }, [open, showInGameBan]);

  // 同步当前帧中的最新对象（防止切局后残留旧引用）
  const activePopoverBond =
    open && showInGameBan && hoveredBond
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

      {!open ? (
        <button
          type="button"
          class={`ov-top-tab ${status.widgetsHidden ? 'is-muted' : ''} ${status.unlocked ? 'is-editing' : ''}`}
          data-direct-click="1"
          data-interactive-surface="1"
          data-top-drawer-zone="1"
          onClick={onToggleOpen}
          title="移入或按 F10 展开全屏控制与战况栏"
        >
          <span class={`ov-top-dot ${dotCls}`} />
          <span class="mono">
            {status.widgetsHidden ? '隐屏 · 恢复' : status.unlocked ? '编辑布局' : badge.tabLabel}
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
              class={`ov-top-btn ${status.unlocked ? 'active' : ''}`}
              onClick={onToggleUnlock}
              title="切换挂件拖拽解锁/锁定（F9）"
            >
              {status.unlocked ? '🔒 锁定' : '🔓 解锁'}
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

          {status.unlocked && (
            <div class="ov-top-edit-row">
              <button
                type="button"
                class={`ov-top-sub-btn ${status.calibrating ? 'active' : ''}`}
                onClick={() => onSetCalibrating(!status.calibrating)}
                title="拖动棋盘 4 个角点校准敌情路线投影"
              >
                {status.calibrating ? '完成校准' : '4角校准'}
              </button>
              <button
                type="button"
                class="ov-top-sub-btn"
                onClick={onResetLayout}
                title="恢复所有挂件与棋盘默认位置"
              >
                重置布局
              </button>
            </div>
          )}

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

          <div class="ov-top-hotkey-hint">F10 展开/收起 · F9 布局 · Esc 关闭</div>
        </div>
      )}
    </div>
  );
}
