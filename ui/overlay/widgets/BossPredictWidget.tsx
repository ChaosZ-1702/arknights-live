import type { ViewState } from '@shared/types';

interface Props {
  state: ViewState;
  hasR14Recap?: boolean;
  onOpenR14Recap?: () => void;
}

export function BossPredictWidget({ state, hasR14Recap = false, onOpenR14Recap }: Props) {
  const bossName = state.boss?.name || `R${state.round} 首领`;
  return (
    <div class="ov-card ov-card-pad">
      <div class="ov-row">
        <span class="ov-title">R{state.round} Boss 伤害预测</span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          {hasR14Recap && onOpenR14Recap && (
            <button
              type="button"
              data-direct-click="1"
              class="ov-btn ov-btn-direct ov-boss-rbtn"
              title="切回查看 R14 Boss 伤害战报（免解锁直点）"
              onClick={onOpenR14Recap}
            >
              R14 战报
            </button>
          )}
          <span class="ov-badge ov-badge-amber">预留接口</span>
        </div>
      </div>
      <div style={{ marginTop: '6px', fontSize: '12px', fontWeight: 600, color: 'var(--ak-amber-soft)' }}>
        目标：{bossName}
      </div>
      <div class="ov-muted" style={{ marginTop: '4px', fontSize: '11px' }}>
        待 Boss 伤害计算调研定型后接入实时总伤预估、血池占比、30 万限伤预警与增伤摆阵。
      </div>
    </div>
  );
}
