/**
 * 纯战斗服 TCP 协议驱动的对局生命周期状态机（无 HTTPS MITM、无 hosts 劫持、无证书依赖）。
 *
 * 实测 15 局完整录包（涵盖 R15 通关、R11/R12 淘汰、中途加入）的协议规律：
 *  1. 开局（waiting -> playing）：
 *     - 正常从头开局：必有 c2s:5 / s2c:6 握手或 s2c:300 全量棋子表（midJoin = false）；
 *     - 中途开始监听：出现任意 302/306 回合包、300..399 业务帧，或双向心跳 c2s:1 + s2c:2（midJoin = true）。
 *  2. 结束（playing -> ending -> ended）：
 *     - 主信号（通关与淘汰 100% 触发，局中 0 误触发）：s2c:302 携带 code=7/8（phase='result'）。
 *       留出 resultGraceMs（默认 3.5s）接住尾随的 341/348 伤害包和结算画面，若期间 TCP FIN/RST 到达则缩短到 600ms 尽快收尾；
 *     - 次信号（中途投降/退局）：活跃战斗流收到 FIN/RST 且无其他活跃战斗流，留 closeGraceMs（默认 4s）防短暂断线重连；
 *     - 兜底信号（静默断线/强杀游戏）：战斗服固定每 3s 发 1/2 心跳（15 局实测最大间隔 4.14s），
 *       持续 idleTimeoutMs（默认 20s）无任何战斗服流量即自动收尾。
 */
import type { Frame } from '../engine/engine';
import { parseGamePhase } from '../engine/parsers';
import type { FlowEvent } from './flows';

export type LifecyclePhase = 'waiting' | 'playing' | 'ending' | 'ended';
export type EndReason = 'result' | 'flow-closed' | 'idle-timeout';

export interface LifecycleOptions {
  /** 收到 s2c:302 结算态（code=7/8）后的尾包宽限期（毫秒） */
  resultGraceMs?: number;
  /** 结算态之后若 TCP 连接已关闭，留给 pcapng 落盘的缓冲时间（毫秒） */
  closeAfterResultMs?: number;
  /** 未见结算态但 TCP FIN/RST 断开后的重连宽限期（毫秒） */
  closeGraceMs?: number;
  /** 对局中连续无任何战斗服流量的超时判定（毫秒） */
  idleTimeoutMs?: number;
  /** 是否允许仅凭双向心跳（c2s:1 + s2c:2）触发中途入局；连续监听第 2 局起应关闭，避免上一局结算画面残余心跳误开新局 */
  allowHeartbeatStart?: boolean;
}

export interface LifecycleInput {
  frames: Frame[];
  flowEvents: FlowEvent[];
  hadBattleTraffic: boolean;
  activeFlowCount: number;
  now: number;
}

export type LifecycleAction =
  | { type: 'start'; midJoin: boolean; round: number | null; detail: string }
  | { type: 'ending'; reason: 'result' | 'flow-closed'; round: number | null; detail: string }
  | { type: 'cancel-ending'; detail: string }
  | { type: 'end'; reason: EndReason; round: number | null; detail: string };

export const DEFAULT_LIFECYCLE_OPTIONS: Required<LifecycleOptions> = {
  resultGraceMs: 3500,
  closeAfterResultMs: 600,
  closeGraceMs: 4000,
  idleTimeoutMs: 20000,
  allowHeartbeatStart: true,
};

export class BattleLifecycleDetector {
  private readonly opts: Required<LifecycleOptions>;
  private state: LifecyclePhase = 'waiting';
  private _midJoin = false;
  private lastRound: number | null = null;
  private lastActivityAt: number | null = null;
  private endReason: EndReason | null = null;
  private endAt: number | null = null;
  private seenC2sHb = false;
  private seenS2cHb = false;

  constructor(opts: LifecycleOptions = {}) {
    this.opts = { ...DEFAULT_LIFECYCLE_OPTIONS, ...opts };
  }

  get phase(): LifecyclePhase {
    return this.state;
  }

  get midJoin(): boolean {
    return this._midJoin;
  }

  get round(): number | null {
    return this.lastRound;
  }

  ingest(input: LifecycleInput): LifecycleAction[] {
    const actions: LifecycleAction[] = [];
    if (this.state === 'ended') return actions;

    const { frames, flowEvents, hadBattleTraffic, activeFlowCount, now } = input;
    const hasActivity = hadBattleTraffic || frames.length > 0 || flowEvents.some((e) => e.kind === 'syn');
    if (hasActivity && (this.state === 'playing' || this.state === 'ending')) {
      this.lastActivityAt = now;
    }

    for (const f of frames) {
      if (this.state === 'waiting') {
        const started = this.tryStartFromFrame(f, now);
        if (started) actions.push(started);
      }

      if (this.state === 'playing') {
        this.lastActivityAt = now;
        if (f.dir === 's2c' && f.msg === 302) {
          const gp = parseGamePhase(f.data);
          if (gp) {
            this.lastRound = gp.round;
            if (gp.phase === 'result') {
              this.state = 'ending';
              this.endReason = 'result';
              this.endAt = now + this.opts.resultGraceMs;
              actions.push({
                type: 'ending',
                reason: 'result',
                round: gp.round,
                detail: `检测到对局结算（R${gp.round}），等待尾包后自动保存…`,
              });
            }
          }
        } else if (f.dir === 's2c' && f.msg === 306 && f.data.length >= 4 && f.data[3] > 0) {
          this.lastRound = f.data[3];
        }
      } else if (this.state === 'ending' && this.endReason === 'flow-closed') {
        // TCP 断开宽限期内若收到新的业务帧（非纯心跳），说明是断线重连，取消收尾
        if (f.msg >= 5) {
          this.state = 'playing';
          this.endReason = null;
          this.endAt = null;
          this.lastActivityAt = now;
          actions.push({ type: 'cancel-ending', detail: '检测到战斗服已重连，继续监听' });
        }
      }
    }

    // 处理 TCP 控制事件（SYN / FIN / RST）
    const sawSyn = flowEvents.some((e) => e.kind === 'syn');
    const sawClose = flowEvents.some((e) => e.kind === 'fin' || e.kind === 'rst');

    if (this.state === 'ending' && this.endReason === 'flow-closed' && sawSyn) {
      this.state = 'playing';
      this.endReason = null;
      this.endAt = null;
      this.lastActivityAt = now;
      actions.push({ type: 'cancel-ending', detail: '检测到新的战斗服连接，继续监听' });
    } else if (this.state === 'ending' && this.endReason === 'result' && sawClose && activeFlowCount === 0) {
      // 结算态且连接已关闭：保留极短落盘缓冲即可收尾
      const sooner = now + this.opts.closeAfterResultMs;
      if (this.endAt == null || sooner < this.endAt) this.endAt = sooner;
    } else if (this.state === 'playing' && sawClose && activeFlowCount === 0) {
      this.state = 'ending';
      this.endReason = 'flow-closed';
      this.endAt = now + this.opts.closeGraceMs;
      actions.push({
        type: 'ending',
        reason: 'flow-closed',
        round: this.lastRound,
        detail: '战斗服连接已关闭，确认无重连后自动保存…',
      });
    }

    actions.push(...this.tick(now));
    return actions;
  }

  tick(now: number): LifecycleAction[] {
    if (this.state === 'ended') return [];

    if (this.state === 'ending' && this.endAt != null && now >= this.endAt) {
      const reason = this.endReason ?? 'result';
      this.state = 'ended';
      return [
        {
          type: 'end',
          reason,
          round: this.lastRound,
          detail:
            reason === 'result'
              ? '对局已结算，正在保存记录'
              : '战斗服连接已断开，正在保存记录',
        },
      ];
    }

    if (
      this.state === 'playing' &&
      this.lastActivityAt != null &&
      now - this.lastActivityAt >= this.opts.idleTimeoutMs
    ) {
      this.state = 'ended';
      this.endReason = 'idle-timeout';
      return [
        {
          type: 'end',
          reason: 'idle-timeout',
          round: this.lastRound,
          detail: '战斗服连接已无流量，自动收尾保存',
        },
      ];
    }

    return [];
  }

  private tryStartFromFrame(f: Frame, now: number): LifecycleAction | null {
    if (f.dir === 'c2s' && f.msg === 1) this.seenC2sHb = true;
    if (f.dir === 's2c' && f.msg === 2) this.seenS2cHb = true;

    // 1) 标准开局握手 / 全量棋子表（300）
    if ((f.dir === 'c2s' && f.msg === 5) || (f.dir === 's2c' && (f.msg === 6 || f.msg === 300))) {
      return this.enterPlaying(false, null, '检测到战斗服开局信号，开始记录', now);
    }

    // 2) s2c:302 阶段快照（排除刚好撞上上一局残余的 result 尾包）
    if (f.dir === 's2c' && f.msg === 302) {
      const gp = parseGamePhase(f.data);
      if (gp) {
        if (gp.phase === 'result') return null;
        const fresh = gp.round === 1 && gp.code <= 3;
        return this.enterPlaying(
          !fresh,
          gp.round,
          fresh ? '检测到第 1 回合开局，开始记录' : `检测到对局已进行到第 ${gp.round} 回合，开始记录`,
          now,
        );
      }
      const round = f.data.length >= 3 ? f.data[2] : 0;
      if (round >= 1 && round <= 30) {
        return this.enterPlaying(round > 1, round, `检测到对局已进行到第 ${round} 回合，开始记录`, now);
      }
    }

    // 3) s2c:306 本机快照
    if (f.dir === 's2c' && f.msg === 306 && f.data.length >= 4 && f.data[3] >= 1) {
      const round = f.data[3];
      return this.enterPlaying(true, round, `检测到对局已进行到第 ${round} 回合，开始记录`, now);
    }

    // 4) 中途加入时先遇到的战斗/操作业务帧（300..399）
    if (f.msg >= 300 && f.msg < 400) {
      return this.enterPlaying(true, null, '检测到对局进行中，开始记录', now);
    }

    // 5) 双向战斗服心跳（c2s:1 + s2c:2 均出现）：仅首局允许中途静默期触发；
    //    连续监听在上一局结算后关闭此规则，避免停留在结算界面时旧连接心跳误判为新开一局
    if (this.opts.allowHeartbeatStart && this.seenC2sHb && this.seenS2cHb) {
      return this.enterPlaying(true, null, '检测到战斗服连接活跃，开始记录', now);
    }

    return null;
  }

  private enterPlaying(midJoin: boolean, round: number | null, detail: string, now: number): LifecycleAction {
    this.state = 'playing';
    this._midJoin = midJoin;
    if (round != null) this.lastRound = round;
    this.lastActivityAt = now;
    return { type: 'start', midJoin, round, detail };
  }
}
