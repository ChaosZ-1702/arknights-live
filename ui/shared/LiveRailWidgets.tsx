import { useMemo, useState } from 'preact/hooks';
import type { ViewState } from '@shared/types';
import { dualBarPct, summarizeMatchAssist } from './assist-stats';
import './live-rail-widgets.css';

const STACK_COLORS = ['#f59e0b', '#38bdf8', '#34d399', '#fb7185', '#a78bfa'];

function BondMiniIcon({ id, name, assetsBase, color }: { id: string; name: string; assetsBase: string; color: string }) {
  const [status, setStatus] = useState<'loading' | 'ok' | 'err'>('loading');
  const url = `${assetsBase}/covenant-icons/${encodeURIComponent(id)}.png`;
  return (
    <span class="lr-bond-ico" style={{ color }}>
      {status !== 'err' && (
        <img
          src={url}
          alt=""
          style={{ position: 'absolute', width: '1px', height: '1px', opacity: 0, pointerEvents: 'none' }}
          onLoad={() => setStatus('ok')}
          onError={() => setStatus('err')}
        />
      )}
      {status === 'ok' ? (
        <span
          class="lr-bond-mask"
          style={{ WebkitMaskImage: `url('${url}')`, maskImage: `url('${url}')` } as Record<string, string>}
        />
      ) : (
        <span class="lr-bond-fb">{Array.from(name).slice(0, 1).join('')}</span>
      )}
    </span>
  );
}

export function RoundStacksWidget({
  state,
  assetsBase,
  disableTooltips = false,
}: {
  state: ViewState | null;
  assetsBase: string;
  disableTooltips?: boolean;
}) {
  const attr = state?.covenantAttribution ?? null;
  const curRound = state?.round ?? 0;
  const prevRound = attr?.prevRound && attr.prevRound >= 1 && attr.prevRound < curRound ? attr.prevRound : null;
  const showDual = prevRound != null;

  const rows = useMemo(() => {
    const bonds = attr?.bonds ?? [];
    return bonds
      .map((b) => {
        const liveBattle = b.liveBattleDelta ?? 0;
        const liveTemp = b.liveBattleTempDelta ?? 0;
        const curDelta = b.roundDelta + liveBattle;
        const prevDelta = b.prevRoundDelta ?? 0;
        return {
          bond: b,
          curDelta,
          prevDelta,
          liveBattle,
          liveTemp,
        };
      })
      .filter((x) => x.curDelta > 0 || x.prevDelta > 0 || x.liveTemp > 0)
      .sort(
        (a, b) =>
          (b.curDelta + b.prevDelta) - (a.curDelta + a.prevDelta) ||
          b.curDelta - a.curDelta ||
          b.prevDelta - a.prevDelta,
      );
  }, [attr?.bonds]);

  const curTotal = useMemo(() => rows.reduce((sum, x) => sum + x.curDelta, 0), [rows]);
  const prevTotal = useMemo(() => rows.reduce((sum, x) => sum + x.prevDelta, 0), [rows]);
  const hasLiveBattle = useMemo(() => rows.some((x) => x.liveBattle > 0 || x.liveTemp > 0), [rows]);

  return (
    <div class="lr-section">
      <div class="lr-sec-head">
        <span class="lr-sec-title">
          {hasLiveBattle && <span class="lr-live-dot" title={disableTooltips ? undefined : '战斗中实时叠层更新'} />}
          回合叠层
        </span>
        {showDual ? (
          <div class="lr-dual-cols mono">
            <span class="lr-col-prev" title={disableTooltips ? undefined : `上回合 R${prevRound} 合计 +${prevTotal}`}>
              R{prevRound}
            </span>
            <span
              class={`lr-col-cur ${hasLiveBattle ? 'is-live' : ''}`}
              title={disableTooltips ? undefined : `本回合 R${curRound} 合计 +${curTotal}`}
            >
              R{curRound}
            </span>
          </div>
        ) : (
          <span class={`lr-badge mono ${hasLiveBattle ? 'is-live' : curTotal > 0 ? 'is-cyan' : ''}`}>
            {curTotal > 0 ? `+${curTotal}` : '0'}
          </span>
        )}
      </div>

      {!state || !curRound ? (
        <div class="lr-empty">对局开始后同步</div>
      ) : rows.length === 0 ? (
        <div class="lr-empty">{showDual ? `R${prevRound}/R${curRound} 暂未叠层` : `R${curRound} 暂未新增叠层`}</div>
      ) : (
        <div class="lr-stack-list">
          {rows.slice(0, 6).map(({ bond: b, curDelta, prevDelta, liveBattle, liveTemp }, idx) => {
            const color = STACK_COLORS[idx % STACK_COLORS.length];
            const tipParts = [b.name];
            if (showDual) tipParts.push(`上回合 R${prevRound}: +${prevDelta}`);
            tipParts.push(`本回合 R${curRound}: +${curDelta}${liveBattle > 0 ? `（含战中实时 +${liveBattle}）` : ''}`);
            if (liveTemp > 0) tipParts.push(`临时 +${liveTemp}`);
            tipParts.push(`总计 ${b.total + liveBattle} 层`);

            if (showDual) {
              return (
                <div
                  key={b.bondId}
                  class={`lr-stack-row is-dual ${liveBattle > 0 ? 'is-live' : ''}`}
                  title={disableTooltips ? undefined : tipParts.join(' · ')}
                >
                  <span class="lr-stack-left">
                    <BondMiniIcon id={b.bondId} name={b.name} assetsBase={assetsBase} color={color} />
                    <span class="lr-stack-name">{b.name}</span>
                  </span>
                  <span class={`lr-stack-prev mono ${prevDelta > 0 ? 'on' : ''}`}>
                    {prevDelta > 0 ? `+${prevDelta}` : '—'}
                  </span>
                  <strong
                    class={`lr-stack-cur mono ${curDelta > 0 || liveTemp > 0 ? 'on' : ''}`}
                    style={curDelta > 0 ? { color } : undefined}
                  >
                    {curDelta > 0 ? `+${curDelta}` : liveTemp > 0 ? `临+${liveTemp}` : '—'}
                  </strong>
                </div>
              );
            }

            return (
              <div
                key={b.bondId}
                class={`lr-stack-row ${liveBattle > 0 ? 'is-live' : ''}`}
                title={disableTooltips ? undefined : tipParts.join(' · ')}
              >
                <span class="lr-stack-left">
                  <BondMiniIcon id={b.bondId} name={b.name} assetsBase={assetsBase} color={color} />
                  <span class="lr-stack-name">{b.name}</span>
                </span>
                <span class="lr-stack-right">
                  {liveBattle > 0 && b.roundDelta > 0 && (
                    <span class="lr-stack-live mono">战+{liveBattle}</span>
                  )}
                  {liveTemp > 0 && curDelta === 0 && (
                    <span class="lr-stack-live mono">临+{liveTemp}</span>
                  )}
                  {curDelta > 0 && (
                    <strong class="lr-stack-val mono" style={{ color }}>
                      +{curDelta}
                    </strong>
                  )}
                </span>
              </div>
            );
          })}

          {showDual && (prevTotal > 0 || curTotal > 0) && (
            <div class="lr-stack-total mono">
              <span>合计</span>
              <span class="lr-stack-prev on">{prevTotal > 0 ? `+${prevTotal}` : '0'}</span>
              <strong class={`lr-stack-cur ${hasLiveBattle ? 'is-live' : curTotal > 0 ? 'is-cyan' : ''}`}>
                {curTotal > 0 ? `+${curTotal}` : '0'}
              </strong>
            </div>
          )}

          {rows.length > 6 && (
            <div class="lr-empty" style={{ textAlign: 'right' }}>
              另有 {rows.length - 6} 项盟约
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function AssistBalanceWidget({
  state,
  disableTooltips = false,
}: {
  state: ViewState | null;
  disableTooltips?: boolean;
}) {
  const summary = useMemo(() => summarizeMatchAssist(state, ''), [state]);
  const {
    seats: seatStats,
    maxBarVal,
    totalLeaks: totalLeaksAll,
    totalCaught: totalCaughtAll,
    totalCappedLeakHp,
    totalSavedHp,
    hasCapDiff,
    mvpRescuer,
  } = summary;

  const liveAssist = state?.assistance ?? null;

  return (
    <div class="lr-section lr-assist-section">
      <div class="lr-sec-head">
        <span class="lr-sec-title">协防与血量</span>
        {liveAssist ? (
          <span class="lr-badge mono is-cyan">R{liveAssist.round} 协防</span>
        ) : totalLeaksAll > 0 ? (
          <span
            class="lr-badge mono is-live"
            title={
              disableTooltips
                ? undefined
                : hasCapDiff
                  ? `原怪兜住 ${totalCaughtAll}/${totalLeaksAll} 只（按每波 ≤10 血折算：折漏 ${totalCappedLeakHp} 血，保 ${totalSavedHp} 血）`
                  : `协防兜住 ${totalCaughtAll}/${totalLeaksAll} 只`
            }
          >
            兜{totalCaughtAll}/{totalLeaksAll}只
          </span>
        ) : (
          <span class="lr-sec-sub">左漏·右救</span>
        )}
      </div>

      {mvpRescuer && (
        <div class="lr-mvp-line">
          <span>兜底王</span>
          <strong class="mono">
            {mvpRescuer.seat}P{mvpRescuer.isSelf ? '我' : ''}·
            {hasCapDiff ? `保${mvpRescuer.savedHp}血` : `救${mvpRescuer.caught}只`}
          </strong>
        </div>
      )}

      {seatStats.length === 0 ? (
        <div class="lr-empty">等待全队状态同步</div>
      ) : (
        <div class="lr-seat-list">
          {seatStats.map((s) => {
            const lBar = dualBarPct(s.leaked, s.cappedLeakHp, maxBarVal, 10);
            const rBar = dualBarPct(s.caught, s.savedHp, maxBarVal, 10);
            const dead = s.hp === 0;
            const damaged = s.hp != null && s.maxHp != null && s.hp < s.maxHp;
            const hpText =
              s.hp != null && s.maxHp != null
                ? `${s.hp}/${s.maxHp}`
                : s.maxHp != null
                  ? `${s.maxHp}`
                  : s.hp != null
                    ? `${s.hp}`
                    : '—';
            const titleText = [
              `${s.seat}P${s.isSelf ? '(我)' : ''}`,
              s.nick,
              s.strategyLabel,
              `原漏 ${s.leaked}（折${s.cappedLeakHp}血/实扣${s.actualLossHp}血）`,
              `救 ${s.caught}（保${s.savedHp}血）`,
            ]
              .filter(Boolean)
              .join(' · ');

            return (
              <div
                key={s.seat}
                class={`lr-seat-card ${s.isSelf ? 'is-self' : ''} ${dead ? 'is-dead' : ''}`}
                title={disableTooltips ? undefined : titleText}
              >
                <div class="lr-seat-top">
                  <div class="lr-seat-id">
                    <strong class={`lr-seat-tag ${s.isSelf ? 'is-self' : ''}`}>
                      {s.seat}P{s.isSelf ? '我' : ''}
                    </strong>
                    {s.strategyLabel && <span class="lr-seat-strat">{s.strategyLabel}</span>}
                  </div>
                  <span class={`lr-seat-hp mono ${dead ? 'dead' : damaged ? 'hurt' : 'full'}`}>
                    ♥{hpText}
                  </span>
                </div>

                <div class="lr-bal-row">
                  <span class={`lr-bal-num-l mono ${s.leaked > 0 ? 'on' : ''}`}>
                    {s.leaked > 0 ? s.leaked : '0'}
                  </span>
                  <div class="lr-track-l">
                    {lBar.outer > 0 && (
                      <div class="lr-fill-l-raw" style={{ width: `${lBar.outer.toFixed(1)}%` }} />
                    )}
                    {lBar.inner > 0 && (
                      <div
                        class={`lr-fill-l ${lBar.hasOverflow ? 'has-over' : ''}`}
                        style={{ width: `${lBar.inner.toFixed(1)}%` }}
                      />
                    )}
                  </div>
                  <div class="lr-axis" />
                  <div class="lr-track-r">
                    {rBar.outer > 0 && (
                      <div class="lr-fill-r-raw" style={{ width: `${rBar.outer.toFixed(1)}%` }} />
                    )}
                    {rBar.inner > 0 && (
                      <div
                        class={`lr-fill-r ${rBar.hasOverflow ? 'has-over' : ''}`}
                        style={{ width: `${rBar.inner.toFixed(1)}%` }}
                      />
                    )}
                  </div>
                  <span class={`lr-bal-num-r mono ${s.caught > 0 ? 'on' : ''}`}>
                    {s.caught > 0 ? s.caught : '0'}
                  </span>
                </div>

                {hasCapDiff && (s.leaked > 0 || s.caught > 0) && (
                  <div class="lr-bal-cap-row mono">
                    <span class={`lr-cap-l ${s.cappedLeakHp < s.leaked ? 'is-capped' : ''}`}>
                      {s.leaked > 0 ? `折${s.cappedLeakHp}血` : ''}
                    </span>
                    <span class={`lr-cap-r ${s.savedHp < s.caught ? 'is-capped' : ''}`}>
                      {s.caught > 0 ? `保${s.savedHp}血` : ''}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
