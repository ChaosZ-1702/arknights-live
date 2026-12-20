import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  anchorToStyle,
  computePhaseLayout,
  DEFAULT_OVERLAY_PREFERENCES,
  resolveOverlayPhase,
} from '@shared/phase-layout';
import { resolveBackquoteTarget } from '@shared/enemy-expand';
import { isShiftedBoardState, resolveActiveBoardQuad } from '@shared/board-projection';
import { solveRoutesForEnemy, type TerrainCellLike } from '@shared/routes-solver';
import type {
  BoardQuad,
  LiveStatus,
  OverlayBridgeApi,
  OverlayPhase,
  OverlayPreferences,
  OverlayRuntimeStatus,
  SimViewState,
  ViewState,
  WidgetId,
} from '@shared/types';
import { BoardProjectionLayer } from './widgets/BoardProjectionLayer';
import { EnemyWidget, type HoveredEnemyTarget } from './widgets/EnemyWidget';
import { SimPredictWidget } from './widgets/SimPredictWidget';
import { BossPredictWidget } from './widgets/BossPredictWidget';
import { BossDamageBarWidget } from './widgets/BossDamageBarWidget';
import { BanPoolWidget } from './widgets/BanPoolWidget';
import { QuickModalLayer, type QuickModalTab } from './widgets/QuickModalLayer';
import { FullscreenTopBar } from './widgets/FullscreenTopBar';

declare global {
  interface Window {
    overlayApi?: OverlayBridgeApi;
  }
}

const DEFAULT_STATUS: OverlayRuntimeStatus = {
  attached: false,
  mode: 'idle',
  railVisible: false,
  unlocked: false,
  unlockReason: 'none',
  widgetsHidden: false,
  targetTitle: '',
  calibrating: false,
};

const BOSS_RECAP_LINGER_SEC = 15;

function hasBossRoundDamage(state: ViewState | null | undefined, round: number): boolean {
  return Boolean(
    state?.damage?.some(
      (d) =>
        d.round === round &&
        (d.startedAt != null || d.operators.length > 0 || d.players.some((p) => p.damage != null)),
    ),
  );
}

function resolvePostMatchBossRound(state: ViewState): number {
  if (state.round >= 15 && hasBossRoundDamage(state, 15)) return 15;
  if (hasBossRoundDamage(state, 14)) return 14;
  return state.round >= 15 ? 15 : 14;
}

export function OverlayApp() {
  const api = window.overlayApi;
  const [state, setState] = useState<ViewState | null>(null);
  const [listening, setListening] = useState(false);
  const [livePhase, setLivePhase] = useState<LiveStatus['phase'] | null>(null);
  const [sim, setSim] = useState<SimViewState | null>(null);
  const [prefs, setPrefs] = useState<OverlayPreferences>(DEFAULT_OVERLAY_PREFERENCES);
  const [status, setStatus] = useState<OverlayRuntimeStatus>(DEFAULT_STATUS);
  const [routeData, setRouteData] = useState<unknown>(null);
  const [terrainCells, setTerrainCells] = useState<TerrainCellLike[] | null>(null);
  const [hoveredEnemy, setHoveredEnemy] = useState<HoveredEnemyTarget | null>(null);
  const [hoveredDmgSegId, setHoveredDmgSegId] = useState<string | null>(null);
  const [r14RecapMode, setR14RecapMode] = useState<'auto' | 'manual' | 'dismissed'>('auto');
  const [r14RecapRemainSec, setR14RecapRemainSec] = useState<number>(BOSS_RECAP_LINGER_SEC);
  const [postMatchRecap, setPostMatchRecap] = useState<{
    state: ViewState;
    defaultRound: number;
    dismissed: boolean;
  } | null>(null);
  const [postMatchRemainSec, setPostMatchRemainSec] = useState<number>(BOSS_RECAP_LINGER_SEC);
  const [draggingId, setDraggingId] = useState<WidgetId | null>(null);
  const [modalTab, setModalTab] = useState<QuickModalTab | null>(null);
  const [banToggleSeq, setBanToggleSeq] = useState(0);
  const [waveToggleSeq, setWaveToggleSeq] = useState(0);
  const [topDrawerOpen, setTopDrawerOpen] = useState(false);
  const [enemyExpand, setEnemyExpand] = useState<{ expanded: boolean; twoCols: boolean }>({
    expanded: false,
    twoCols: false,
  });

  const hoverInteractiveRef = useRef(false);
  const topHoverRef = useRef(false);
  const topPinnedRef = useRef(false);
  const suppressTopHoverRef = useRef(false);
  const hoveredDmgSegRef = useRef<string | null>(null);
  const hoveredDmgCardRef = useRef(false);
  const lastBossCombatStateRef = useRef<ViewState | null>(null);
  const phaseRef = useRef<OverlayPhase>('idle');
  const syncDirectHoverRef = useRef<(next: boolean) => void>(() => {});
  const statusUnlockedRef = useRef(false);
  const isPreviewRef = useRef(false);
  const enterTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);

  hoveredDmgSegRef.current = hoveredDmgSegId;
  statusUnlockedRef.current = status.unlocked;
  const isPreview = status.targetTitle.includes('预览');
  isPreviewRef.current = isPreview;

  // 将前端全屏下拉栏开关态同步给主进程，以便仅在展开时动态捕获 Escape（平时绝不拦截游戏 Esc）
  useEffect(() => {
    void api?.setDrawerOpen?.(topDrawerOpen);
  }, [api, topDrawerOpen]);

  const clearTopTimers = () => {
    if (enterTimerRef.current != null) {
      window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    if (leaveTimerRef.current != null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  const setActiveModal = (next: QuickModalTab | null) => {
    setModalTab(next);
    void api?.openModal?.(next);
  };

  // 外侧窄侧栏显示时自动收起全屏顶隙下拉栏，避免重复
  useEffect(() => {
    if (status.railVisible) {
      clearTopTimers();
      topPinnedRef.current = false;
      topHoverRef.current = false;
      setTopDrawerOpen(false);
    }
  }, [status.railVisible]);

  const dispatchBackquoteToggle = () => {
    const target = resolveBackquoteTarget(phaseRef.current);
    if (target === 'ban_pool') {
      setBanToggleSeq((n) => n + 1);
    } else if (target === 'enemy') {
      setWaveToggleSeq((n) => n + 1);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (modalTab) setActiveModal(null);
        topPinnedRef.current = false;
        setTopDrawerOpen(false);
      } else if (e.code === 'Backquote' || e.key === '`') {
        dispatchBackquoteToggle();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalTab]);

  useEffect(() => {
    if (!api) return;
    const syncDirectHover = (next: boolean) => {
      if (hoverInteractiveRef.current === next) return;
      hoverInteractiveRef.current = next;
      void api.setHoverInteractive?.(next);
    };
    syncDirectHoverRef.current = syncDirectHover;

    const syncTopHover = (inTopZone: boolean) => {
      if (!inTopZone) {
        suppressTopHoverRef.current = false;
      }
      if (inTopZone === topHoverRef.current) return;
      topHoverRef.current = inTopZone;
      clearTopTimers();
      if (inTopZone) {
        if (suppressTopHoverRef.current) return;
        enterTimerRef.current = window.setTimeout(() => {
          enterTimerRef.current = null;
          if (!suppressTopHoverRef.current) setTopDrawerOpen(true);
        }, 120);
      } else {
        leaveTimerRef.current = window.setTimeout(() => {
          leaveTimerRef.current = null;
          if (!topPinnedRef.current && !statusUnlockedRef.current) {
            setTopDrawerOpen(false);
          }
        }, 320);
      }
    };

    const handlePoint = (px: number, py: number, updateHoverTargets: boolean) => {
      const hit = document.elementFromPoint(px, py);
      const isInteractive = Boolean(hit?.closest('[data-direct-click="1"], [data-interactive-surface="1"]'));
      syncDirectHover(isInteractive);
      syncTopHover(Boolean(hit?.closest('[data-top-drawer-zone="1"]')));
      hoveredDmgCardRef.current = Boolean(hit?.closest('.ov-boss-dmg-card'));

      if (!updateHoverTargets) return;
      const segEl = hit?.closest('[data-dmg-seg]') as HTMLElement | null;
      const nextSegId = segEl?.dataset.dmgSeg || null;
      setHoveredDmgSegId((prev) => (prev === nextSegId ? prev : nextSegId));

      const el = hit?.closest('[data-enemy-id]') as HTMLElement | null;
      if (!el) {
        setHoveredEnemy((prev) => (prev ? null : prev));
        return;
      }
      const enemyId = el.dataset.enemyId || '';
      const name = el.dataset.enemyName || enemyId;
      const isBounty = el.dataset.enemyBounty === '1';
      const rNum = Number(el.dataset.enemyRound || 0);
      const round = Number.isFinite(rNum) && rNum > 0 ? rNum : undefined;
      setHoveredEnemy((prev) =>
        prev && prev.enemyId === enemyId && Boolean(prev.isBounty) === isBounty && prev.round === round
          ? prev
          : { enemyId, name, isBounty, round },
      );
    };

    const unsubs: Array<() => void> = [
      api.onFrame((payload) => {
        const nextState = payload.state;
        const nextPhase = resolveOverlayPhase(nextState);
        phaseRef.current = nextPhase;
        if (nextPhase === 'boss_combat') {
          if (hasBossRoundDamage(nextState, 14) || hasBossRoundDamage(nextState, 15)) {
            lastBossCombatStateRef.current = nextState;
          }
          setPostMatchRecap((prev) => (prev ? null : prev));
        } else if (nextPhase === 'idle') {
          const snap = lastBossCombatStateRef.current;
          if (snap) {
            lastBossCombatStateRef.current = null;
            setPostMatchRecap({
              state: snap,
              defaultRound: resolvePostMatchBossRound(snap),
              dismissed: false,
            });
            setPostMatchRemainSec(BOSS_RECAP_LINGER_SEC);
          }
        } else {
          lastBossCombatStateRef.current = null;
          setPostMatchRecap((prev) => (prev ? null : prev));
        }
        setState(nextState);
        setListening(Boolean(payload.listening));
        setLivePhase(payload.live?.phase ?? null);
      }),
      api.onSimState((s) => setSim(s)),
      api.onStatus((st) => setStatus(st)),
      api.onPreferences((p) => setPrefs(p)),
    ];

    const onDomMove = (ev: MouseEvent) => {
      handlePoint(ev.clientX, ev.clientY, isPreviewRef.current);
    };
    const onDomLeave = () => {
      syncDirectHover(false);
      syncTopHover(false);
      hoveredDmgCardRef.current = false;
    };
    window.addEventListener('mousemove', onDomMove);
    window.addEventListener('mouseleave', onDomLeave);
    unsubs.push(() => {
      window.removeEventListener('mousemove', onDomMove);
      window.removeEventListener('mouseleave', onDomLeave);
      clearTopTimers();
      hoveredDmgCardRef.current = false;
      syncDirectHover(false);
    });

    if (api.onCursor) {
      unsubs.push(
        api.onCursor((pos) => {
          if (!pos.inside) {
            syncDirectHover(false);
            syncTopHover(false);
            hoveredDmgCardRef.current = false;
            setHoveredEnemy((prev) => (prev ? null : prev));
            setHoveredDmgSegId((prev) => (prev ? null : prev));
            return;
          }
          handlePoint(pos.x * window.innerWidth, pos.y * window.innerHeight, true);
        }),
      );
    }
    if (api.onModal) {
      unsubs.push(
        api.onModal(({ tab }) => {
          setModalTab(tab === 'sim' || tab === 'team' || tab === 'attr' ? tab : null);
        }),
      );
    }
    if (api.onWavePlanToggle) {
      unsubs.push(
        api.onWavePlanToggle(() => {
          dispatchBackquoteToggle();
        }),
      );
    }
    if (api.onDrawerToggle) {
      unsubs.push(
        api.onDrawerToggle(() => {
          clearTopTimers();
          suppressTopHoverRef.current = false;
          setTopDrawerOpen((prev) => {
            const next = !prev;
            topPinnedRef.current = next;
            if (!next) {
              suppressTopHoverRef.current = topHoverRef.current;
              syncDirectHover(false);
            }
            return next;
          });
        }),
      );
    }
    if (api.onEscape) {
      unsubs.push(
        api.onEscape(() => {
          clearTopTimers();
          topPinnedRef.current = false;
          // 若按 Esc 时鼠标正悬停在顶隙区域，抑制自动悬停再展开，直到鼠标移出一次
          suppressTopHoverRef.current = topHoverRef.current;
          setTopDrawerOpen(false);
          setModalTab(null);
          syncDirectHover(false);
        }),
      );
    }
    void api.getPreferences().then((p) => {
      if (p) setPrefs(p);
    });
    void api.routeData().then((d) => setRouteData(d));
    void api.ready();
    return () => {
      unsubs.forEach((u) => u());
    };
  }, [api]);

  // 加载当前关卡真实地形障碍，确保 SPFA 路线严格绕开箱子/墙壁/高台
  const mapStage = state && state.round >= 14 ? 'boss' : 'initial';
  useEffect(() => {
    if (!api || !state?.mapId) {
      setTerrainCells(null);
      return;
    }
    let alive = true;
    void api.terrainMap(state.mapId, mapStage).then((bundle) => {
      if (!alive) return;
      const cells = (bundle as { cells?: TerrainCellLike[] } | null)?.cells;
      setTerrainCells(Array.isArray(cells) ? cells : null);
    });
    return () => {
      alive = false;
    };
  }, [api, state?.mapId, mapStage]);

  const phase = useMemo(() => resolveOverlayPhase(state), [state]);
  phaseRef.current = phase;
  const layout = useMemo(() => computePhaseLayout(phase, prefs), [phase, prefs]);
  const boardShifted = useMemo(() => isShiftedBoardState(state), [state]);
  const activeBoardQuad = useMemo(
    () => resolveActiveBoardQuad(prefs, boardShifted),
    [prefs, boardShifted],
  );
  const solvedRoutes = useMemo(() => {
    if (!hoveredEnemy || !state || !routeData) return [];
    return solveRoutesForEnemy(routeData, state, hoveredEnemy, terrainCells);
  }, [hoveredEnemy, state, routeData, terrainCells]);

  useEffect(() => {
    setHoveredEnemy(null);
    if (!state || state.round < 15) {
      setR14RecapMode('auto');
      setR14RecapRemainSec(BOSS_RECAP_LINGER_SEC);
    }
  }, [phase, state?.round]);

  const startDragWidget = (id: WidgetId, targetPhase: OverlayPhase = phase) => (ev: MouseEvent) => {
    if (!status.unlocked || !api) return;
    if ((ev.target as HTMLElement)?.closest('button')) return;
    const target = ev.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origLeft = rect.left;
    const origTop = rect.top;
    setDraggingId(id);

    const onMove = (me: MouseEvent) => {
      const vw = Math.max(1, window.innerWidth);
      const vh = Math.max(1, window.innerHeight);
      const nextX = Math.max(0, Math.min(95, ((origLeft + (me.clientX - startX)) / vw) * 100));
      const nextY = Math.max(0, Math.min(92, ((origTop + (me.clientY - startY)) / vh) * 100));
      setPrefs((prev) => ({
        ...prev,
        positionOverrides: {
          ...prev.positionOverrides,
          [targetPhase]: {
            ...(prev.positionOverrides?.[targetPhase] || {}),
            [id]: { x: Number(nextX.toFixed(2)), y: Number(nextY.toFixed(2)) },
          },
        },
      }));
    };
    const onUp = () => {
      setDraggingId(null);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setPrefs((latest) => {
        void api.setPreferences({ positionOverrides: latest.positionOverrides });
        return latest;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleQuadChange = (nextQuad: BoardQuad) => {
    if (boardShifted) {
      setPrefs((prev) => ({ ...prev, readyBoardQuad: nextQuad }));
      void api?.setPreferences({ readyBoardQuad: nextQuad });
      return;
    }
    setPrefs((prev) => ({ ...prev, boardQuad: nextQuad }));
    void api?.setPreferences({ boardQuad: nextQuad });
  };

  const assetsBase = api?.assetsBase || '../../../assets';
  const hasR14Damage = hasBossRoundDamage(state, 14);
  const showR14RecapInPrep =
    phase === 'boss_prep' &&
    state?.round === 15 &&
    hasR14Damage &&
    r14RecapMode !== 'dismissed' &&
    !prefs.disabledWidgets?.boss_damage;
  const showPostMatchRecap =
    phase === 'idle' &&
    Boolean(postMatchRecap && !postMatchRecap.dismissed) &&
    !prefs.disabledWidgets?.boss_damage;
  const bossDamageVisible =
    !status.widgetsHidden &&
    (showR14RecapInPrep || showPostMatchRecap || layout.boss_damage.visible);

  useEffect(() => {
    if (!bossDamageVisible) {
      setHoveredDmgSegId(null);
      if (hoveredDmgCardRef.current) {
        hoveredDmgCardRef.current = false;
        syncDirectHoverRef.current(false);
      }
    }
  }, [bossDamageVisible]);

  // R14 结束切入 R15 休整时自动滞留 15s（悬停面板或解锁态时暂停倒计时，防止截图被打断）
  const r14AutoCounting = showR14RecapInPrep && r14RecapMode === 'auto';
  useEffect(() => {
    if (!r14AutoCounting) return;
    setR14RecapRemainSec(BOSS_RECAP_LINGER_SEC);
    const timer = window.setInterval(() => {
      if (hoveredDmgSegRef.current || hoveredDmgCardRef.current || statusUnlockedRef.current) return;
      setR14RecapRemainSec((prev) => {
        if (prev <= 1) {
          setR14RecapMode('dismissed');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [r14AutoCounting]);

  // 终波 Boss（R15 通关/结算或 R14 结束）后自动滞留 15s（悬停面板或解锁态时暂停，点击收起或进入新对局立即消失）
  useEffect(() => {
    if (!showPostMatchRecap) return;
    setPostMatchRemainSec(BOSS_RECAP_LINGER_SEC);
    const timer = window.setInterval(() => {
      if (hoveredDmgSegRef.current || hoveredDmgCardRef.current || statusUnlockedRef.current) return;
      setPostMatchRemainSec((prev) => {
        if (prev <= 1) {
          setPostMatchRecap((cur) => (cur ? { ...cur, dismissed: true } : null));
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [showPostMatchRecap, postMatchRecap?.state]);

  const bossCombatLayout = useMemo(() => computePhaseLayout('boss_combat', prefs), [prefs]);
  const usePostMatchSnapshot = phase === 'idle' && Boolean(postMatchRecap);
  const bossDamageState = usePostMatchSnapshot ? postMatchRecap!.state : state;
  const bossDamageAnchor = usePostMatchSnapshot
    ? bossCombatLayout.boss_damage.anchor
    : layout.boss_damage.anchor;
  const dismissBossRecap = showPostMatchRecap
    ? () => {
        setPostMatchRecap((cur) => (cur ? { ...cur, dismissed: true } : null));
        syncDirectHoverRef.current(false);
      }
    : showR14RecapInPrep
      ? () => {
          setR14RecapMode('dismissed');
          syncDirectHoverRef.current(false);
        }
      : null;

  const wrapClass = (id: WidgetId, visibleOverride?: boolean) => {
    const spec = layout[id];
    const isVisible = !status.widgetsHidden && (visibleOverride !== undefined ? visibleOverride : spec.visible);
    return [
      'ov-widget',
      spec.theme === 'tactical' ? 'ov-tactical' : 'ov-hud',
      !isVisible ? 'ov-hidden' : '',
      draggingId === id ? 'ov-dragging' : '',
    ]
      .filter(Boolean)
      .join(' ');
  };

  const enemyAnchorStyle =
    phase === 'prep' && enemyExpand.expanded && !prefs.positionOverrides?.prep?.enemy
      ? { bottom: '38%', right: '11.5%', width: enemyExpand.twoCols ? '35%' : '22%' }
      : anchorToStyle(layout.enemy.anchor);

  // 全屏或外侧窄侧栏未显示时，启用方案 B 顶隙隐藏拉片 → 下拉虚拟侧栏
  const showFullscreenTopBar = !status.railVisible;

  return (
    <div
      class={`ov-stage ${status.unlocked ? 'ov-unlocked' : ''}`}
      style={{
        opacity: prefs.opacity,
        ...(isPreview
          ? {
              border: '1px dashed rgba(56, 189, 248, 0.45)',
              background: 'rgba(10, 14, 20, 0.08)',
            }
          : {}),
      }}
    >
      {/* 4×9 战场透视投影层：悬停敌人/悬赏路径 + 准备态/查看队友偏移自适应 + 4角校准 */}
      {!status.widgetsHidden && (
        <BoardProjectionLayer
          quad={activeBoardQuad}
          shifted={boardShifted}
          routes={solvedRoutes}
          formation={null}
          calibrating={status.calibrating}
          onQuadChange={handleQuadChange}
        />
      )}

      {state && (
        <>
          <div
            class={wrapClass('sim')}
            style={anchorToStyle(layout.sim.anchor)}
            onMouseDown={startDragWidget('sim')}
          >
            <SimPredictWidget
              state={state}
              sim={sim}
              assetsBase={assetsBase}
              unlocked={status.unlocked}
              onRerun={() => {
                void api?.simRun({ force: true });
              }}
              onOpenDetail={() => setActiveModal('sim')}
            />
          </div>

          <div
            class={wrapClass('ban_pool')}
            style={anchorToStyle(layout.ban_pool.anchor)}
            onMouseDown={startDragWidget('ban_pool')}
          >
            <BanPoolWidget
              state={state}
              assetsBase={assetsBase}
              active={phase === 'prematch' && !status.widgetsHidden && layout.ban_pool.visible}
              unlocked={status.unlocked}
              defaultExpanded={isPreview}
              toggleSignal={banToggleSeq}
            />
          </div>

          <div
            class={wrapClass('enemy')}
            style={enemyAnchorStyle}
            onMouseDown={startDragWidget('enemy')}
          >
            <EnemyWidget
              sim={sim}
              spec={layout.enemy}
              state={state}
              assetsBase={assetsBase}
              unlocked={status.unlocked}
              hovered={hoveredEnemy}
              toggleSignal={waveToggleSeq}
              onHoverEnemy={setHoveredEnemy}
              onExpandedChange={setEnemyExpand}
            />
          </div>

          <div
            class={wrapClass('boss_predict', showR14RecapInPrep ? false : undefined)}
            style={anchorToStyle(layout.boss_predict.anchor)}
            onMouseDown={startDragWidget('boss_predict')}
          >
            <BossPredictWidget
              state={state}
              hasR14Recap={phase === 'boss_prep' && state.round === 15 && hasR14Damage}
              onOpenR14Recap={() => setR14RecapMode('manual')}
            />
          </div>

          <div
            class={wrapClass('boss_damage', showR14RecapInPrep || showPostMatchRecap ? true : undefined)}
            style={anchorToStyle(bossDamageAnchor)}
            onMouseDown={startDragWidget('boss_damage', usePostMatchSnapshot ? 'boss_combat' : phase)}
          >
            <BossDamageBarWidget
              state={bossDamageState!}
              assetsBase={assetsBase}
              unlocked={status.unlocked}
              defaultRound={
                usePostMatchSnapshot ? postMatchRecap!.defaultRound : showR14RecapInPrep ? 14 : null
              }
              forceSettled={usePostMatchSnapshot}
              dismissCountdownSec={
                showPostMatchRecap
                  ? postMatchRemainSec
                  : r14AutoCounting
                    ? r14RecapRemainSec
                    : null
              }
              dismissTitle={
                usePostMatchSnapshot
                  ? '收起战报（悬停面板可暂停倒计时）'
                  : '收起战报，切回 R15 预测卡（随时可再切回；悬停面板可暂停倒计时）'
              }
              onDismissToPredict={dismissBossRecap}
              hoveredSegId={hoveredDmgSegId}
              onHoverSegId={setHoveredDmgSegId}
            />
          </div>

          <QuickModalLayer
            tab={modalTab}
            state={state}
            sim={sim}
            assetsBase={assetsBase}
            onSelectTab={(t) => setActiveModal(t)}
            onClose={() => setActiveModal(null)}
            onRerunSim={() => {
              void api?.simRun({ force: true });
            }}
          />
        </>
      )}

      {/* 全屏模式（或无外侧窄侧栏时）：方案 B 顶隙隐藏拉片 → 下拉虚拟侧栏 */}
      {showFullscreenTopBar && (
        <FullscreenTopBar
          open={topDrawerOpen || status.unlocked}
          listening={listening}
          livePhase={livePhase}
          state={state}
          sim={sim}
          status={status}
          assetsBase={assetsBase}
          onToggleOpen={() => {
            clearTopTimers();
            suppressTopHoverRef.current = false;
            setTopDrawerOpen((prev) => {
              const next = !prev;
              topPinnedRef.current = next;
              if (!next) suppressTopHoverRef.current = true;
              return next;
            });
          }}
          onClose={() => {
            clearTopTimers();
            topPinnedRef.current = false;
            suppressTopHoverRef.current = true;
            setTopDrawerOpen(false);
            hoverInteractiveRef.current = false;
            void api?.setHoverInteractive?.(false);
            if (status.unlocked) {
              void api?.toggleUnlock();
            }
          }}
          onToggleUnlock={() => {
            void api?.toggleUnlock();
          }}
          onSetCalibrating={(on) => {
            void api?.setCalibrating(on);
          }}
          onResetLayout={() => {
            void api?.resetLayout();
          }}
          onRerunSim={() => {
            void api?.simRun({ force: true });
          }}
        />
      )}
    </div>
  );
}
