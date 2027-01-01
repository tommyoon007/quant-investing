/* ============================================================
   퀀트투자 · 지금 살 자리  (UI: 📊 퀀트 브리핑 미니앱 스타일)
   데이터: ./data/quant_data.json (Yahoo Finance 실제 데이터)
   탭: ① 📊 브리핑  ② ⭐ 종목 추천  ③ 🎯 매매 타이밍
   - 백엔드 없이 브라우저에서 직접 계산한다 (미니앱 app.py 와 같은 규칙).
   ============================================================ */
(() => {
  'use strict';

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

  /* ───────────── 상수 (미니앱과 동일) ───────────── */
  const WEIGHTS = { quality: 25, momentum: 35, earnings: 40 };  // 한박자 선행 세팅
  const FACTORS = ['quality', 'momentum', 'earnings'];
  const TOP_N = 10;
  const TOP_PREVIEW = 12;
  const BUY_PREVIEW = 12;
  const WARN_PREVIEW = 12;
  const SELL_PREVIEW = 15;
  const VIEW_NAMES = { brief: '브리핑', recs: '종목 추천', timing: '매매 타이밍' };
  const GROUP_LABEL = { buy: '🟢 매수 타점', warn: '🟡 익절 접근', sell: '🔴 매도·이탈' };

  const SIG = { rLo: 40, rHi: 53, dLo: 0, dHi: 10, dW: 1.2 };
  const EXIT_RULES = { rsiCut: 68, rsiHot: 70, devHot: 25, devCut: -3, stop1: -8, stop2: -10 };

  const CRITERIA = [
    'EPS 서프라이즈 > 0%',
    'RSI(14) 40~65',
    '300일선 위 또는 150·300선 정배열',
    '300일선 이격 -12%~+20%',
    '1년 수익률 < 100%',
  ];
  const TIMING_CRITERIA = [
    '🟢 매수 타점: 한박자 선행 통과 + RSI 40~53 + 300일선 이격 0%~+10%',
    '🟡 익절 접근: 한박자 선행 통과 + (RSI 62~65 또는 300일선 이격 +17%~+20%)',
    '🔴 매도·이탈: RSI ≥ 68 과열 또는 150·300일선 동시 이탈',
  ];
  const EXIT_CRITERIA = [
    '📈 1차 분할 익절: RSI(14) 68 이상 — 70 이상이면 과열 경고·추격 금지',
    '🔥 이격 과열: 300일선 이격 +25% 이상이면 신규 매수 자제·보유분 일부 정리',
    '✂️ 전제 이탈 손절: 300일선 종가 -3% 이하 이탈 — 상승 전제 붕괴, 손절·비중 축소',
    '🛡️ 기계적 손절선: 매수 단가 대비 -8%(1차) ~ -10%(마지노선)',
  ];

  const state = {
    data: null,
    stocks: [],
    rows: [],        // [score, stock] 한박자 선행 통과 (종합점수 내림차순)
    top: [],
    rest: [],
    sectors: [],
    recs: null,
    timing: null,
    note: null,
    view: 'brief',
    timingGroup: 'buy',
    buyExpanded: false,
    warnExpanded: false,
    sellExpanded: false,
    allExpanded: false,
    selected: null,
    loading: false,
    live: null,          // { at, count, elapsed, mode } — 마지막 실시간 반영 결과
    liveBusy: '',        // 실시간 불러오는 중 안내 문구
    liveLoading: false,
  };

  /* ───────────── 포맷 helpers ───────────── */
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const num = (v, d = 1) => (isNum(v) ? v.toFixed(d) : '—');
  const pct = (v, d = 1) => (isNum(v) ? `${v > 0 ? '+' : ''}${v.toFixed(d)}%` : '—');
  const money = (v) => (isNum(v) ? `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—');
  const cls = (v) => (isNum(v) ? (v > 0 ? 'pos' : v < 0 ? 'neg' : '') : '');
  const median = (arr) => {
    const a = arr.filter(isNum).slice().sort((x, y) => x - y);
    if (!a.length) return null;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('on'), 2400);
  }

  /* 52주 전고점까지 남은 여력(%) — 고점 대비 -10%면 +11.1% */
  function upsideToHigh(fromHigh) {
    if (!isNum(fromHigh)) return null;
    const base = 1 + fromHigh / 100;
    return base > 0 ? (1 / base - 1) * 100 : null;
  }

  /* ───────────── 가장 가까운 핵심 이평선 근접도 ─────────────
     일봉 150일·300일, 주봉 150주·300주 중 이격이 가장 작은 선.
     근접도 = 100 - |이격| (0~100). 위(+)면 지지, 아래(-)면 저항 테스트. */
  const MA_LINES = [
    ['ma150Dev', '150일'],
    ['ma300Dev', '300일'],
    ['w150Dev', '150주'],
    ['w300Dev', '300주'],
  ];

  function nearestMA(t) {
    if (!t) return null;
    let best = null;
    for (const [key, label] of MA_LINES) {
      const v = t[key];
      if (!isNum(v)) continue;
      if (!best || Math.abs(v) < Math.abs(best.dev)) best = { key, label, dev: v };
    }
    if (!best) return null;
    best.near = Math.max(0, Math.min(100, Math.round(100 - Math.abs(best.dev))));
    best.side = best.dev >= 0 ? '지지' : '저항';
    return best;
  }

  /* ───────────── 한박자 선행 필터 ───────────── */
  function isLeadSetup(s) {
    const t = s.technical || {};
    const e = s.earnings || {};
    const eps = e.epsSurprise;
    const rsi = t.rsi14;
    const d300 = t.ma300Dev;
    if (!isNum(eps) || eps <= 0) return false;
    if (!isNum(rsi) || rsi < 40 || rsi > 65) return false;
    if (!isNum(d300) || d300 > 20 || d300 < -12) return false;
    if (!(t.above300 === true || t.goldenAlign === true)) return false;
    if (isNum(t.ret12m) && t.ret12m >= 100) return false;
    return true;
  }

  function totalScore(s) {
    let sum = 0, wsum = 0;
    for (const f of FACTORS) {
      const v = s.scores ? s.scores[f] : null;
      const w = WEIGHTS[f] || 0;
      if (isNum(v) && w > 0) { sum += v * w; wsum += w; }
    }
    if (wsum === 0) return isNum(s.scores && s.scores.base) ? s.scores.base : null;
    return sum / wsum;
  }

  /* ───────────── 투자 시점 ▲ / ▼ ───────────── */
  function inBuyZone(s) {
    const t = s.technical || {};
    const rsi = t.rsi14, d300 = t.ma300Dev;
    if (!isNum(rsi) || !isNum(d300)) return false;
    return isLeadSetup(s) && rsi >= SIG.rLo && rsi <= SIG.rHi && d300 >= SIG.dLo && d300 <= SIG.dHi;
  }

  function zoneGap(rsi, d300) {
    let g = 0;
    if (isNum(rsi)) g += Math.max(0, rsi - SIG.rHi) + Math.max(0, SIG.rLo - rsi);
    if (isNum(d300)) g += (Math.max(0, d300 - SIG.dHi) + Math.max(0, SIG.dLo - d300)) * SIG.dW;
    return g;
  }

  function timingSignal(s) {
    const t = s.technical || {};
    const rsi = t.rsi14, d300 = t.ma300Dev, price = t.price;
    const spark = (t.spark || []).filter(isNum);
    if (!isNum(rsi) || !isNum(d300) || !isNum(price) || price <= 0 || spark.length < 6) return null;

    /* 2·3·5거래일 수익률과 전일 RSI·300일선 이격은 원본 일봉에서 계산해 둔 값을 그대로 쓴다
       (스파크라인은 60점 다운샘플이라 점 간격이 약 4.3거래일 — 구간 수익률·전일값 대용으로 쓰지 않는다).
       값이 없는 옛 데이터는 근사하지 않고 비워 둔다 */
    const ret2 = isNum(t.ret2d) ? t.ret2d : null;
    const ret3 = isNum(t.ret3d) ? t.ret3d : null;
    const mh = t.macdHist, dayChg = t.dayChangePct;

    const rsiPrev = isNum(t.rsi14Prev) ? t.rsi14Prev : null;
    const d300Prev = isNum(t.ma300DevPrev) ? t.ma300DevPrev : null;
    const delta = (rsiPrev != null || d300Prev != null)
      ? zoneGap(rsi, d300) - zoneGap(rsiPrev != null ? rsiPrev : rsi, d300Prev != null ? d300Prev : d300)
      : 0;
    const tail = `RSI ${rsi.toFixed(0)} · 300일선 ${pct(d300)}`;

    if (inBuyZone(s)) {
      if (isNum(ret3) && ret3 >= 0.3 && (!isNum(ret2) || ret2 >= -0.5)) {
        return { dir: 'up', label: '반등', why: `3일 ${pct(ret3)} 반등 — ${tail}`, inZone: true };
      }
      if (isNum(mh) && mh > 0 && isNum(ret2) && ret2 > 0.5) {
        return { dir: 'up', label: '반등', why: `2일 ${pct(ret2)} 반등 · MACD 개선 — ${tail}`, inZone: true };
      }
      if (isNum(dayChg) && dayChg >= 1 && isNum(ret2) && ret2 > 0) {
        return { dir: 'up', label: '반등', why: `오늘 ${pct(dayChg)} 반등 — ${tail}`, inZone: true };
      }
      return {
        dir: 'down', label: '조정중',
        why: `${isNum(ret3) ? `3일 ${pct(ret3)} 눌림` : '눌림 진행'} — ${tail}`,
        inZone: true,
      };
    }

    if (delta <= -0.5) return { dir: 'up', label: '타점접근', why: `타점 쪽으로 다가오는 중 — ${tail}`, inZone: false };
    if (delta >= 0.5) return { dir: 'down', label: '멀어짐', why: `타점에서 더 멀어지는 중 — ${tail}`, inZone: false };
    if (isNum(ret2) && ret2 > 0) return { dir: 'up', label: '타점접근', why: `제자리에서 조금씩 회복 — ${tail}`, inZone: false };
    return { dir: 'down', label: '멀어짐', why: `제자리에서 조금씩 밀림 — ${tail}`, inZone: false };
  }

  /* 근거 문구 — 미니앱 build_reason */
  function rsiWord(r) {
    if (r < 45) return `RSI ${r.toFixed(0)} 과열 전 여유`;
    if (r <= 55) return `RSI ${r.toFixed(0)} 안정권`;
    return `RSI ${r.toFixed(0)} 상승 초입`;
  }
  function devWord(d) {
    if (d < 0) return `300일선 ${pct(d)} 아래 · 저항 근접`;
    if (d < 5) return `300일선 ${pct(d)} 딱 위`;
    if (d <= 12) return `300일선 ${pct(d)} 초입`;
    return `300일선 ${pct(d)} 상단 근접`;
  }
  function buildReason(eps, rsi, d300) {
    const parts = [];
    if (isNum(eps)) parts.push(`실적 ${pct(eps)} 서프`);
    if (isNum(rsi)) parts.push(rsiWord(rsi));
    if (isNum(d300)) parts.push(devWord(d300));
    return parts.length ? parts.join(' · ') : '조건 통과';
  }

  /* ───────────── 매도(익절) · 손절 신호 ───────────── */
  function exitSignals(s) {
    const t = s.technical || {};
    const rsi = t.rsi14, d300 = t.ma300Dev;
    const out = [];
    if (isNum(rsi) && rsi >= EXIT_RULES.rsiHot) {
      out.push({ tone: 'hot', text: `🔥 과열 RSI ${Math.floor(rsi)}`, tip: `RSI(14) ${rsi.toFixed(1)} — 70 이상 과열 구간. 1차 분할 익절, 추격 매수 금지` });
    } else if (isNum(rsi) && rsi >= EXIT_RULES.rsiCut) {
      out.push({ tone: 'warm', text: `📈 익절권 RSI ${Math.floor(rsi)}`, tip: `RSI(14) ${rsi.toFixed(1)} — 68 이상. 1차 분할 익절 검토 구간` });
    }
    if (isNum(d300) && d300 >= EXIT_RULES.devHot) {
      out.push({ tone: 'warm', text: `🔥 이격 과열 ${pct(d300, 0)}`, tip: `300일선 이격 ${pct(d300)} — +25% 이상 이격 과열. 신규 매수 자제, 보유분 일부 정리` });
    }
    if (isNum(d300) && d300 <= EXIT_RULES.devCut) {
      out.push({ tone: 'cut', text: `✂️ 300선 ${pct(d300, 0)} 이탈`, tip: `300일선 종가 ${pct(d300)} — -3% 이하 이탈. 추세 전제 붕괴, 손절 라인 확인` });
    }
    return out;
  }

  function buildWarns(t, q, e) {
    const warns = [];
    const pe = q.peTrailing, peF = q.peForward;
    if (isNum(pe) && pe >= 60) warns.push(`PER ${pe.toFixed(0)}배 고밸류 — 변동성 큼`);
    else if (isNum(pe) && pe <= 0) warns.push('적자 또는 PER 산출 불가');
    const d300 = t.ma300Dev;
    if (isNum(d300) && d300 >= 15) warns.push(`300일선 ${pct(d300)} 상단 근접 — 추격 매수 신중`);
    const r12 = t.ret12m;
    if (isNum(r12) && r12 >= 80) warns.push(`1년 ${pct(r12, 0)} 이미 많이 올라 부담`);
    const up = e.targetUpside;
    if (isNum(up) && up < -5) warns.push(`증권가 목표가보다 ${Math.abs(up).toFixed(0)}% 위`);
    const chg = t.dayChangePct;
    if (isNum(chg) && chg >= 7) warns.push(`오늘 ${pct(chg)} 급등 — 단기 과열 주의`);
    if (isNum(peF) && isNum(pe) && peF > 0 && pe > 0 && peF > pe * 1.5) {
      warns.push(`내년 예상 PER ${peF.toFixed(0)}배 — 이익 감소 전망`);
    }
    return warns.slice(0, 2);
  }

  /* ───────────── 카드 데이터 ───────────── */
  function timingSignalPack(s) {
    const sig = timingSignal(s);
    if (!sig) return null;
    const ma = nearestMA(s.technical || {});
    if (ma) {
      sig.ma = `${ma.label} ${ma.near}%`;
      sig.side = ma.side;
    }
    return sig;
  }

  function downsample(vals, n) {
    const a = (vals || []).filter(isNum);
    if (a.length <= n) return a.map((v) => Math.round(v * 100) / 100);
    const step = (a.length - 1) / (n - 1);
    const out = [];
    for (let i = 0; i < n; i++) out.push(Math.round(a[Math.round(i * step)] * 100) / 100);
    return out;
  }

  function cardOf(s, score, rank) {
    const t = s.technical || {};
    const q = s.quality || {};
    const e = s.earnings || {};
    const sc = s.scores || {};
    return {
      rank,
      ticker: s.ticker,
      name: s.name,
      sector: s.sectorKo || '기타',
      industry: s.industry,
      price: t.price,
      change: t.dayChangePct,
      score,
      q: sc.quality, m: sc.momentum, e: sc.earnings,
      eps: e.epsSurprise,
      epsEst: e.epsEstimate,
      epsAct: e.epsActual,
      reportDate: e.reportDate,
      nextEarnings: e.nextEarnings,
      daysToEarnings: e.daysToEarnings,
      options: s.options || null,
      rsi: t.rsi14,
      d150: t.ma150Dev,
      w150: t.w150Dev,
      w300: t.w300Dev,
      d300: t.ma300Dev,
      ret12m: t.ret12m,
      ret1m: t.ret1m,
      pe: q.peTrailing,
      peFwd: q.peForward,
      roe: q.roe,
      upside: e.targetUpside,
      above300: !!t.above300,
      align: !!t.goldenAlign,
      high52: t.high52,
      fromHigh: t.fromHigh52,
      toHigh: upsideToHigh(t.fromHigh52),
      spark: downsample(t.spark, 40),
      reason: buildReason(e.epsSurprise, t.rsi14, t.ma300Dev),
      warns: buildWarns(t, q, e),
      exits: exitSignals(s),
      signal: timingSignalPack(s),
      cross: crossOf(s),
      inZone: inBuyZone(s),
      live: t.liveAt || null,
      stop8: isNum(t.price) ? t.price * (100 + EXIT_RULES.stop1) / 100 : null,
      stop10: isNum(t.price) ? t.price * (100 + EXIT_RULES.stop2) / 100 : null,
    };
  }

  function compactOf(s, score, rank) {
    const t = s.technical || {};
    const q = s.quality || {};
    const e = s.earnings || {};
    const sig = timingSignal(s);
    let signal = null;
    if (sig) {
      const ma = nearestMA(t);
      signal = { dir: sig.dir, label: sig.label, why: sig.why, ma: ma ? `${ma.label} ${ma.near}%` : null, side: ma ? ma.side : null };
    }
    return {
      rank,
      ticker: s.ticker,
      name: s.name,
      sector: s.sectorKo || '기타',
      industry: s.industry,
      score,
      eps: e.epsSurprise,
      rsi: t.rsi14,
      d300: t.ma300Dev,
      d150: t.ma150Dev,
      w150: t.w150Dev,
      w300: t.w300Dev,
      ret12m: t.ret12m,
      pe: q.peTrailing,
      price: t.price,
      change: t.dayChangePct,
      fromHigh: t.fromHigh52,
      toHigh: upsideToHigh(t.fromHigh52),
      high52: t.high52,
      roe: q.roe,
      upside: e.targetUpside,
      nextEarnings: e.nextEarnings,
      daysToEarnings: e.daysToEarnings,
      options: s.options || null,
      align: !!t.goldenAlign,
      above300: !!t.above300,
      spark: downsample(t.spark, 28),
      reason: buildReason(e.epsSurprise, t.rsi14, t.ma300Dev),
      exits: exitSignals(s),
      signal,
      inZone: inBuyZone(s),
      cross: crossOf(s),
      live: t.liveAt || null,
      stop8: isNum(t.price) ? t.price * (100 + EXIT_RULES.stop1) / 100 : null,
      stop10: isNum(t.price) ? t.price * (100 + EXIT_RULES.stop2) / 100 : null,
    };
  }

  /* ───────────── ⭐ 종목 추천 ───────────── */
  function pePoints(pe) {
    if (!isNum(pe) || pe <= 0) return 0;
    if (pe <= 12) return 25;
    if (pe >= 40) return 0;
    return 25 * (40 - pe) / 28;
  }

  function recEntryNote(rsi, d300, fromHigh) {
    const bits = [];
    if (isNum(d300)) {
      if (d300 < 0) bits.push(`300일선 ${pct(d300)} 지지 확인 후 1차`);
      else if (d300 <= 6) bits.push(`300일선 ${pct(d300)} 바로 위 — 현 자리 1차 분할`);
      else if (d300 <= 12) bits.push(`300일선 ${pct(d300)} 초입 — 눌림 시 1차`);
      else bits.push(`300일선 ${pct(d300)} — 조정 시 분할`);
    }
    if (isNum(fromHigh) && fromHigh <= -5) bits.push(`52주 고점 ${fromHigh.toFixed(0)}% 아래`);
    return bits.length ? bits.join(' · ') : '300일선 지지 확인 후 분출';
  }

  function recStars(score, eps, rsi, pe, d300) {
    const parts = [];
    parts.push(isNum(score)
      ? { k: '퀀트 점수 70+', s: '퀀트', v: score >= 70 ? 1 : (score >= 60 ? 0.5 : 0), d: `${score.toFixed(0)}점` }
      : { k: '퀀트 점수 70+', s: '퀀트', v: 0, d: '—' });
    parts.push(isNum(eps)
      ? { k: 'EPS 서프 +15%+', s: 'EPS', v: eps >= 15 ? 1 : (eps >= 8 ? 0.5 : 0), d: pct(eps) }
      : { k: 'EPS 서프 +15%+', s: 'EPS', v: 0, d: '—' });
    parts.push(isNum(rsi)
      ? { k: 'RSI 40~55 눌림', s: 'RSI', v: (rsi >= 40 && rsi <= 55) ? 1 : (rsi <= 60 ? 0.5 : 0), d: rsi.toFixed(0) }
      : { k: 'RSI 40~55 눌림', s: 'RSI', v: 0, d: '—' });
    parts.push(isNum(pe) && pe > 0
      ? { k: 'PER 20배 이하', s: 'PER', v: pe <= 20 ? 1 : (pe <= 30 ? 0.5 : 0), d: `${pe.toFixed(1)}배` }
      : { k: 'PER 20배 이하', s: 'PER', v: 0, d: '—' });
    parts.push(isNum(d300)
      ? { k: '300일선 0~+12% 지지', s: '300선', v: (d300 >= 0 && d300 <= 12) ? 1 : ((d300 >= -5 && d300 < 0) || (d300 > 12 && d300 <= 17) ? 0.5 : 0), d: pct(d300) }
      : { k: '300일선 0~+12% 지지', s: '300선', v: 0, d: '—' });

    let total = parts.reduce((a, p) => a + p.v, 0);
    total = Math.round(total * 2) / 2;
    const label = total >= 4.5 ? '매우 높음' : total >= 3.5 ? '높음' : total >= 2.5 ? '보통' : '낮음';
    return { stars: total, label, parts };
  }

  function buildRecs(rows, limit = 6) {
    const picked = [];
    for (const [score, s] of rows) {
      const t = s.technical || {};
      const q = s.quality || {};
      const e = s.earnings || {};
      const eps = e.epsSurprise;
      const rsi = t.rsi14;
      const d300 = t.ma300Dev;
      const pe = q.peTrailing;
      const pef = q.peForward;
      /* 🔴 매도·이탈 상태 종목은 추천 후보에서도 제외 */
      const timingNow = classifyTiming(s);
      if (timingNow && timingNow.group === 'sell') continue;

      const quantPt = clamp((score || 0) / 100, 0, 1) * 25;
      const earnPt = isNum(eps) ? clamp(eps / 30, 0, 1) * 25 : 0;
      const valuePt = Math.max(pePoints(pe), pePoints(pef) * 0.9);
      let rsiPt = isNum(rsi) ? 25 - Math.abs(rsi - 47) * 2.2 : 12;
      rsiPt = clamp(rsiPt, 0, 25);
      let devPt = isNum(d300) ? 25 - Math.abs(d300 - 5) * 1.3 : 12;
      devPt = clamp(devPt, 0, 25);
      const entryPt = 0.55 * rsiPt + 0.45 * devPt;

      const balanced = quantPt * 0.35 + earnPt * 0.25 + valuePt * 0.25 + entryPt * 0.15;
      const pick = Math.round(balanced * 4 * 10) / 10;
      const star = recStars(score, eps, rsi, pe, d300);

      if (isNum(pe) && pe > 60) continue;
      if (isNum(rsi) && rsi > 60) continue;
      if (isNum(score) && score < 50) continue;

      const bits = [];
      if (isNum(score)) bits.push(`퀀트 종합 ${score.toFixed(0)}점`);
      if (isNum(eps)) bits.push(`실적 ${pct(eps)} 서프`);
      if (isNum(pe)) bits.push(`PER ${pe.toFixed(1)}배`);
      if (isNum(rsi)) bits.push(`RSI ${rsi.toFixed(0)} ${rsi <= 53 ? '눌림' : '안정권'}`);
      const why = `${bits.join(' · ')} — 네 가지가 고르게 받쳐 주는 자리`;

      const cautions = buildWarns(t, q, e).slice();
      if (isNum(pef) && isNum(pe) && pef > pe * 1.3) cautions.push(`내년 예상 PER ${pef.toFixed(0)}배 — 이익 성장 둔화 가능`);
      if (isNum(d300) && d300 >= 10) cautions.push(`300일선 ${pct(d300)} — 상단 근접, 조정 때 분할이 안전`);
      if (isNum(t.ret12m) && t.ret12m >= 60) cautions.push(`1년 ${pct(t.ret12m, 0)} 상승 — 추격 매수는 부담`);
      if (e.nextEarnings) cautions.push(`다음 실적 ${e.nextEarnings} — 발표 전후 변동성`);
      if (!cautions.length) cautions.push('실적 발표일 전후 변동성 — 발표 전 비중 확대는 신중');
      const uniq = [];
      for (const c of cautions) if (!uniq.includes(c)) uniq.push(c);

      const card = cardOf(s, score, 0);
      picked.push({
        ...card,
        pick,
        star,
        breakdown: {
          quant: Math.round(quantPt * 10) / 10,
          earnings: Math.round(earnPt * 10) / 10,
          value: Math.round(valuePt * 10) / 10,
          entry: Math.round(entryPt * 10) / 10,
        },
        why,
        entry: recEntryNote(rsi, d300, t.fromHigh52),
        caution: uniq[0],
        cautions: uniq.slice(0, 2),
      });
    }

    picked.sort((a, b) => (b.star.stars - a.star.stars) || (b.pick - a.pick));

    const out = [];
    const perSector = {};
    const seenNames = new Set();
    for (const c of picked) {
      const sec = c.sector;
      const nm = String(c.name || '').trim().toLowerCase();
      if (nm && seenNames.has(nm)) continue;
      if ((perSector[sec] || 0) >= 2) continue;
      perSector[sec] = (perSector[sec] || 0) + 1;
      if (nm) seenNames.add(nm);
      out.push(c);
      if (out.length >= limit) break;
    }
    out.forEach((c, i) => { c.rank = i + 1; });

    return {
      count: out.length,
      stocks: out,
      pool: rows.length,
      criteria: [
        '한박자 선행 통과 종목 중에서만 선별',
        '균형 점수 = 퀀트 종합 35% + 실적 서프 25% + 밸류(PER) 25% + 진입 자리(RSI·300일선) 15%',
        '추천 강도 ★ = 퀀트 70+ / EPS 서프 +15%+ / RSI 40~55 / PER 20배 이하 / 300일선 0~+12% 각 1점 (경계 0.5점)',
        'PER 60배 초과 · RSI 60 초과 · 🔴 매도·이탈 종목은 제외, 같은 섹터 최대 2종목, 별 높은 순 정렬',
        '추천은 후보 정리이며 매수 권유가 아님',
      ],
    };
  }

  /* ───────────── 🎯 매매 타이밍 분류 ───────────── */
  function classifyTiming(s) {
    const t = s.technical || {};
    const e = s.earnings || {};
    const eps = e.epsSurprise;
    const rsi = t.rsi14;
    const d300 = t.ma300Dev;
    const lead = isLeadSetup(s);

    let group = null;
    const tags = [];
    if (lead && isNum(rsi) && rsi >= 40 && rsi <= 53 && isNum(d300) && d300 >= 0 && d300 <= 10) group = 'buy';
    else if (lead && ((isNum(rsi) && rsi >= 62 && rsi <= 65) || (isNum(d300) && d300 >= 17 && d300 <= 20))) group = 'warn';

    const hot = isNum(rsi) && rsi >= 68;
    const broken = (t.above150 === false) && (t.above300 === false);
    /* 매도·이탈은 EPS 서프라이즈와 무관하게 과열·추세 이탈만으로 판정한다
       (EPS 결측·어닝쇼크 종목이 🔴 그룹에서 빠지던 버그 수정) */
    if (hot || broken) {
      group = 'sell';
      if (hot) tags.push('과열');
      if (broken) tags.push('이탈');
    }
    if (!group) return null;

    const epsTxt = isNum(eps) ? `실적 ${pct(eps)} 서프` : '';
    const rsiTxt = isNum(rsi) ? `RSI ${rsi.toFixed(0)}` : '';
    const d300Txt = isNum(d300) ? `300일선 ${pct(d300)}` : '';
    const head = (parts) => parts.filter(Boolean).join(' · ');

    let why, action;
    if (group === 'buy') {
      const place = isNum(d300) ? (d300 <= 3 ? '300일선에 붙은 자리' : '300일선 초입') : '눌림 자리';
      why = `${head([epsTxt, rsiTxt ? `${rsiTxt} 눌림` : '', place])} → 300일선 지지 확인되면 분할 매수 타점`;
      action = '분할 매수';
    } else if (group === 'warn') {
      const where = (isNum(rsi) && rsi >= 62 && rsi <= 65 && isNum(d300) && d300 >= 17 && d300 <= 20)
        ? '과열 직전 + 300일선 상한 근접'
        : (isNum(rsi) && rsi >= 62 && rsi <= 65 ? '과열 직전' : '300일선 상한 근접');
      why = `${head([epsTxt, rsiTxt, d300Txt, where])} → 신규 매수는 자제, 보유분 익절 준비`;
      action = '익절 준비';
    } else {
      if (hot && broken) why = `${head([`${rsiTxt} 과열`, '150·300일선 동시 이탈', d300Txt])} → 과열 뒤 추세까지 꺾임, 익절·비중 축소 검토`;
      else if (hot) why = `${head([`${rsiTxt} 과열 진입`, d300Txt, epsTxt])} → 단기 과열, 일부 익절 검토`;
      else why = `${head(['150·300일선 동시 이탈', d300Txt, epsTxt])} → 추세 이탈, 손절·비중 축소 검토`;
      action = '익절·축소';
    }
    return { group, tags, why, action };
  }

  function timingEntry(s, score, rank) {
    const got = classifyTiming(s);
    if (!got) return null;
    const t = s.technical || {};
    const q = s.quality || {};
    const e = s.earnings || {};
    const sig = timingSignalPack(s);
    const base = {
      rank,
      group: got.group,
      why: got.why,
      action: got.action,
      ticker: s.ticker,
      name: s.name,
      sector: s.sectorKo || '기타',
      industry: s.industry,
      score,
      price: t.price,
      change: t.dayChangePct,
      rsi: t.rsi14,
      d300: t.ma300Dev,
      d150: t.ma150Dev,
      w150: t.w150Dev,
      w300: t.w300Dev,
      eps: e.epsSurprise,
      pe: q.peTrailing,
      ret12m: t.ret12m,
      roe: q.roe,
      upside: e.targetUpside,
      fromHigh: t.fromHigh52,
      toHigh: upsideToHigh(t.fromHigh52),
      high52: t.high52,
      above150: t.above150 === true,
      above300: t.above300 === true,
      align: !!t.goldenAlign,
      nextEarnings: e.nextEarnings,
      daysToEarnings: e.daysToEarnings,
      options: s.options || null,
      spark: downsample(t.spark, 40),
      exits: exitSignals(s),
      signal: sig,
      cross: crossOf(s),
      live: t.liveAt || null,
      stop8: isNum(t.price) ? t.price * (100 + EXIT_RULES.stop1) / 100 : null,
      stop10: isNum(t.price) ? t.price * (100 + EXIT_RULES.stop2) / 100 : null,
    };
    if (got.group === 'buy' || got.group === 'warn') base.tags = got.tags;
    else base.tags = got.tags;
    return base;
  }

  function buildTiming(stocks, rows) {
    const groups = { buy: [], warn: [], sell: [] };
    for (const s of stocks) {
      const ent = timingEntry(s, totalScore(s), 0);
      if (ent) groups[ent.group].push(ent);
    }
    groups.buy.sort((a, b) => (isNum(b.score) ? b.score : -1) - (isNum(a.score) ? a.score : -1));
    groups.warn.sort((a, b) => ((isNum(b.rsi) ? b.rsi : 0) - (isNum(a.rsi) ? a.rsi : 0)) ||
      ((isNum(b.d300) ? b.d300 : -99) - (isNum(a.d300) ? a.d300 : -99)));
    groups.sell.sort((a, b) => {
      const aHot = a.tags.includes('과열'), bHot = b.tags.includes('과열');
      if (aHot !== bHot) return aHot ? -1 : 1;
      if (aHot) return (isNum(b.rsi) ? b.rsi : 0) - (isNum(a.rsi) ? a.rsi : 0);
      return (isNum(a.d300) ? a.d300 : 999) - (isNum(b.d300) ? b.d300 : 999);
    });
    for (const k of Object.keys(groups)) groups[k].forEach((ent, i) => { ent.rank = i + 1; });

    const sellHot = groups.sell.filter((x) => x.tags.includes('과열')).length;
    const sellBroken = groups.sell.filter((x) => x.tags.includes('이탈')).length;

    return {
      groups,
      counts: {
        buy: groups.buy.length,
        warn: groups.warn.length,
        sell: groups.sell.length,
        total: groups.buy.length + groups.warn.length + groups.sell.length,
        sellHot,
        sellBroken,
        lead: rows.length,
        universe: stocks.length,
      },
      criteria: TIMING_CRITERIA,
      exitCriteria: EXIT_CRITERIA,
    };
  }

  /* ───────────── 브리핑 자동 요약 ───────────── */
  const NOTES_KEY = 'quant_notes_v1';

  function readNotes() {
    try {
      const raw = JSON.parse(localStorage.getItem(NOTES_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (_) { return []; }
  }
  function writeNotes(list) {
    try { localStorage.setItem(NOTES_KEY, JSON.stringify(list.slice(0, 30))); } catch (_) { /* ignore */ }
  }

  function buildNote() {
    const m = (state.data && state.data.meta) || {};
    const pass = state.rows.length;
    const c = state.timing.counts;
    const top = state.top;
    const tickers = top.slice(0, 5).map((x) => x.ticker).join(' · ') || '—';
    const rsiMed = median(state.rows.map(([, s]) => s.technical ? s.technical.rsi14 : null));
    const devMed = median(state.rows.map(([, s]) => s.technical ? s.technical.ma300Dev : null));
    const secTop = state.sectors[0];
    const bounce = state.timing.groups.buy.filter((x) => x.signal && x.signal.dir === 'up').length;
    const dip = c.buy - bounce;

    const title = c.buy > 0
      ? `실적은 먼저 터졌고 주가는 아직 초입 — 매수 타점 ${c.buy}종목`
      : '실적은 터졌지만 지금은 타점 밖 — 지켜볼 자리';
    const summary =
      `전체 ${c.universe}종목 중 한박자 선행 조건을 통과한 건 ${pass}종목이에요. ` +
      `그중 지금 매수 타점 안은 ${c.buy}종목, 익절 접근 ${c.warn}종목, 매도·이탈 ${c.sell}종목입니다. ` +
      `종합점수 1~5위는 ${tickers}입니다.`;
    const body =
      `조건은 네 가지만 기억하시면 돼요. ① 최근 분기 실적(EPS)이 예상보다 좋았고 ② 주가는 아직 과열 전(RSI 40~65)이고 ` +
      `③ 300일선 위에서 너무 멀리는 안 뛰었고(-12%~+20%) ④ 1년에 100% 넘게 오른 종목은 뺐습니다. ` +
      `통과 종목의 RSI 중간값은 ${num(rsiMed, 0)}, 300일선 이격 중간값은 ${pct(devMed)}이고, ` +
      `가장 많이 걸린 섹터는 ${secTop ? `${secTop.name}(${secTop.count}종목)` : '—'}입니다. ` +
      `타점 안 ${c.buy}종목은 ▲ 반등 ${bounce} · ▼ 조정중 ${dip}으로 갈렸어요.`;
    const items = top.slice(0, 5).map((x) => {
      const sigTxt = x.signal ? `, ${x.signal.dir === 'up' ? '▲' : '▼'} ${x.signal.label}` : '';
      /* 이유 문구에 이미 있는 내용(예: 300일선 상단 근접)은 한 번만 적는다 */
      const head = x.warns && x.warns.length && !(x.reason || '').includes(x.warns[0].slice(0, 6)) ? ` ${x.warns[0]}.` : '';
      return {
        ticker: x.ticker,
        text: `${x.reason} — 종합 ${num(x.score)}점${sigTxt}.${head}`,
      };
    });
    const caution =
      '이 목록은 조건을 기계적으로 통과한 후보일 뿐 매수 추천이 아닙니다. ' +
      'RSI 68 이상은 1차 분할 익절, 300일선 -3% 이탈은 손절 검토 — 매수 단가 대비 -8~-10%를 마지노선으로 두세요.';

    const note = { date: m.as_of || '', title, summary, body, items, caution };
    const saved = readNotes();
    const key = m.as_of || '';
    if (key && !saved.some((n) => n.date === key)) {
      saved.unshift(note);
      writeNotes(saved);
    }
    const history = readNotes().filter((n) => n.date !== key).slice(0, 6);
    return { latest: note, history, count: readNotes().length };
  }

  /* ───────────── 렌더 조각 ───────────── */
  function sparkSVG(vals, up) {
    if (!vals || vals.length < 2) return '';
    const min = Math.min(...vals), max = Math.max(...vals);
    const span = (max - min) || 1;
    const W = 100, H = 30, pad = 2;
    const pts = vals.map((v, i) => {
      const x = (i / (vals.length - 1)) * W;
      const y = H - pad - ((v - min) / span) * (H - pad * 2);
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    });
    const color = up ? 'var(--pos)' : 'var(--neg)';
    const id = `g${Math.random().toString(36).slice(2, 8)}`;
    return `<svg class="spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">` +
      `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="${color}" stop-opacity="0.28"/>` +
      `<stop offset="100%" stop-color="${color}" stop-opacity="0"/>` +
      `</linearGradient></defs>` +
      `<polygon fill="url(#${id})" points="0,30 ${pts.join(' ')} 100,30"/>` +
      `<polyline fill="none" stroke="${color}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(' ')}"/>` +
      `</svg>`;
  }

  function badge(label, value, kind) {
    return `<span class="badge ${kind || ''}"><i>${esc(label)}</i>${esc(value)}</span>`;
  }

  /* ───────────── 옵션 예상 변동폭 · 실적 임박 ───────────── */
  const EARNINGS_SOON_DAYS = 14;
  const KST_DATE_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
  function kstTodayMs() {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(KST_DATE_FMT.format(new Date()));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : Date.now();
  }
  /* 다음 실적까지 남은 일수 — 지금(한국 시각 오늘) 기준으로 다시 계산 */
  function earnDaysOf(s) {
    const ne = s && s.nextEarnings;
    if (typeof ne === 'string') {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ne);
      if (m) return Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - kstTodayMs()) / 86400000);
    }
    return isNum(s && s.daysToEarnings) ? s.daysToEarnings : null;
  }
  function optOf(s) {
    const o = s && s.options;
    return o && isNum(o.expectedMovePct) ? o : null;
  }
  function optBadge(s) {
    const o = optOf(s);
    if (!o) return '';
    const bits = [];
    bits.push(`MarketData.app 옵션 체인 ${o.asOf || '—'} 기준 ${o.expiry || '—'} 만기(${isNum(o.dte) ? o.dte.toFixed(0) + '일' : '—'})`);
    if (isNum(o.atmStrike)) bits.push(`ATM 행사가 $${num(o.atmStrike, 2)}`);
    if (isNum(o.atmStraddle)) bits.push(`ATM 스트래들 $${num(o.atmStraddle, 2)}`);
    if (isNum(o.atmIvPct)) bits.push(`ATM IV ${num(o.atmIvPct, 1)}%`);
    const tip = `옵션 예상 변동폭 ±${num(o.expectedMovePct, 1)}% — ${bits.join(' · ')} · 만기까지 1σ 예상 범위(약 68% 확률)`;
    return `<span class="badge opt" title="${esc(tip)}"><i>예상변동</i>±${esc(num(o.expectedMovePct, 1))}%</span>`;
  }
  function earnSoonBadge(s) {
    const d = earnDaysOf(s);
    if (!isNum(d) || d < 0 || d > EARNINGS_SOON_DAYS) return '';
    const kind = d <= 7 ? 'hot' : 'warm';
    const label = d === 0 ? 'D-DAY' : `D-${d}`;
    const tip = `실적 발표 임박 — ${s.nextEarnings || ''} (${d === 0 ? '오늘' : d + '일 뒤'}) · ${EARNINGS_SOON_DAYS}일 이내`;
    return `<span class="badge ${kind}" title="${esc(tip)}"><i>실적</i>${esc(label)}</span>`;
  }
  function earnDateText(s) {
    if (!s || !s.nextEarnings) return '—';
    const d = earnDaysOf(s);
    if (!isNum(d) || d < 0) return String(s.nextEarnings);
    return `${s.nextEarnings} · ${d === 0 ? 'D-DAY' : `D-${d}`}`;
  }
  function optKvRow(s) {
    const o = optOf(s);
    if (!o) return '';
    const extra = [o.expiry ? `${String(o.expiry).slice(5).replace('-', '/')} 만기` : '',
      isNum(o.dte) ? `${o.dte.toFixed(0)}일` : ''].filter(Boolean).join(' · ');
    return kvRow('옵션 예상 변동폭', `±${num(o.expectedMovePct, 1)}%${extra ? ` · ${esc(extra)}` : ''}`);
  }

  /* ───────────── 🔗 교차 배지 (예언자 섹터 기상 · 파생 레이더 옵션 벽/GEX) ───────────── */
  function crossOf(s) {
    const cx = s && s.crossContext;
    if (!cx) return null;
    return { sector: cx.sector || null, deriv: cx.deriv || null, smartMoney: cx.smartMoney || null };
  }

  function crashPillHTML() {
    const m = (state.data && state.data.meta) || {};
    const cr = (m.crossContext || {}).crash;
    if (!cr || !isNum(cr.score)) return '';
    const sc = cr.score;
    const tone = sc >= 62 ? 'hi' : (sc >= 34 ? 'mid' : 'lo');
    const band = cr.band_label || cr.status_text || '';
    const tip = `market-crash-alert 미국 증시 폭락 위험지수 ${sc}/100 · ${band}` +
      (cr.band_meaning ? ` — ${cr.band_meaning}` : '') +
      (cr.latest_observation ? ` · 기준일 ${cr.latest_observation}` : '') +
      (isNum(cr.vix) ? ` · VIX ${cr.vix}` : '') + (isNum(cr.vvix) ? ` · VVIX ${cr.vvix}` : '') +
      (cr.updated_at_kst ? ` · ${cr.updated_at_kst}` : '');
    return `<span class="pill crash ${tone}" title="${esc(tip)}">🛡️ 크래시 <b class="num">${esc(sc)}</b> · ${esc(band)}</span>`;
  }

  function crossBadges(s) {
    const cx = s && s.cross;
    if (!cx) return '';
    const out = [];
    const sec = cx.sector;
    if (sec && isNum(sec.score)) {
      const nm = `${sec.icon || ''}${sec.name || '섹터'}`.trim();
      const tip = `${sec.name} 섹터 기상 온도 ${num(sec.score, 1)}/100 (${sec.label || ''})` +
        (isNum(sec.expected3mPct) ? ` · 3개월 기대 ${pct(sec.expected3mPct, 2)}${sec.direction ? ' (' + sec.direction + ')' : ''}` : '') +
        (isNum(sec.expected12mPct) ? ` · 12개월 기대 ${pct(sec.expected12mPct, 2)}` : '') +
        ' · 예언자 공개 JSON';
      out.push(`<span class="badge cross" title="${esc(tip)}"><i>${esc(nm)}</i>${esc(sec.emoji || '')} ${esc(num(sec.score, 0))}</span>`);
    }
    const dv = cx.deriv;
    if (dv) {
      const bits = [];
      if (isNum(dv.callWall) && isNum(dv.putWall)) bits.push(`콜벽 ${num(dv.callWall, 2)} / 풋벽 ${num(dv.putWall, 2)}`);
      if (isNum(dv.maxPain)) bits.push(`MP ${num(dv.maxPain, 2)}`);
      if (isNum(dv.pcr)) bits.push(`PCR ${num(dv.pcr, 2)}`);
      if (dv.gexRegime) bits.push(`GEX ${dv.gexRegime === 'positive' ? '+' : (dv.gexRegime === 'negative' ? '−' : '')}${isNum(dv.gexNetM) ? ' ' + dv.gexNetM.toFixed(1) : ''}`);
      if (bits.length) {
        const tip = `파생 레이더(${dv.asOf || '—'}) 최신 스냅샷 — ${bits.join(' · ')}` +
          (isNum(dv.upper) && isNum(dv.lower) ? ` · 경계 ${num(dv.lower, 2)}~${num(dv.upper, 2)}` : '');
        out.push(`<span class="badge cross deriv" title="${esc(tip)}"><i>파생</i>${esc(bits.slice(0, 2).join(' · '))}</span>`);
      }
    }
    return out.join('');
  }

  function smUsdB(v) {
    if (!isNum(v)) return '—';
    return `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toFixed(2)}B`;
  }

  function crossKvRows(s) {
    const cx = s && s.cross;
    if (!cx) return '';
    const h = [];
    const row = (k, v) => `<div class="kv-cross"><span>${esc(k)}</span><b>${v}</b></div>`;
    const sec = cx.sector;
    const secSm = sec && sec.smartMoney ? sec.smartMoney : null;
    if (sec) {
      h.push(row('섹터 날씨', `${esc((sec.icon || '') + (sec.name || ''))} ${esc(sec.emoji || '')} ${num(sec.score, 1)}/100`));
      if (isNum(sec.expected3mPct)) h.push(row('섹터 3개월 기대', `${pct(sec.expected3mPct, 2)}${sec.direction ? ' · ' + esc(sec.direction) : ''}`));
      if (secSm && secSm.flow) {
        const f = secSm.flow;
        const fr = isNum(f.flow_ratio_20d_pct) ? ` (${esc(f.direction || '')} ${f.flow_ratio_20d_pct > 0 ? '+' : ''}${f.flow_ratio_20d_pct.toFixed(1)}%)` : '';
        const vr = isNum(f.volume_ratio_20d) ? ` · 거래량 ${f.volume_ratio_20d.toFixed(2)}x` : '';
        h.push(row('섹터 자금흐름(20일)', `${esc(f.symbol || '')} ${esc(smUsdB(f.flow_20d_usd_b))}${fr}${vr}`));
      }
    }
    const dv = cx.deriv;
    if (dv) {
      if (dv.callWall != null || dv.putWall != null) h.push(row('파생 콜벽 / 풋벽', `${dv.callWall != null ? num(dv.callWall, 2) : '—'} / ${dv.putWall != null ? num(dv.putWall, 2) : '—'}`));
      if (dv.maxPain != null) h.push(row('파생 Max Pain', `${num(dv.maxPain, 2)}${dv.pcr != null ? ' · PCR ' + num(dv.pcr, 2) : ''}`));
      if (dv.gexRegime) h.push(row('파생 GEX', `${esc(dv.gexRegime)}${dv.gexNetM != null ? ' · ' + dv.gexNetM + 'M' : ''}${dv.gexFlip != null ? ' · 플립 ' + num(dv.gexFlip, 2) : ''}`));
      if (dv.asOf) h.push(row('파생 기준일', `${esc(dv.asOf)}${isNum(dv.bull) ? ' · ' + dv.bull + '/' + dv.box + '/' + dv.bear + '%' : ''}`));
    }
    // 💰 예언자 스마트머니 — 종목 자체(미국 개별주) 우선, 없으면 해당 섹터 요약을 표시
    const tsm = cx.smartMoney || null;
    const ins = (tsm && tsm.insider) || (secSm && secSm.insider) || null;
    if (ins) {
      const b = isNum(ins.buy_count) ? ins.buy_count : ins.buys;
      const sl = isNum(ins.sell_count) ? ins.sell_count : ins.sells;
      const isTicker = !!(tsm && tsm.insider);
      const ratio = isNum(ins.buy_sell_ratio) ? ` · 비율 ${ins.buy_sell_ratio.toFixed(2)}` : '';
      const txt = ins.verdict === '거래 없음' ? '거래 없음' : `매수 ${b || 0} · 매도 ${sl || 0}${ratio} · ${ins.verdict || ''}`;
      h.push(row(isTicker ? 'SEC 내부자(30일)' : '섹터 내부자(30일)', esc(txt)));
    }
    const ea = (tsm && tsm.earnings) || (secSm && secSm.earnings) || null;
    if (ea) {
      const isTicker = !!(tsm && tsm.earnings);
      const parts = [];
      if (isNum(ea.surprise_pct)) parts.push(`최근 분기 ${pct(ea.surprise_pct, 1)}${ea.quarter ? ' (' + esc(ea.quarter) + ')' : ''}`);
      else if (isNum(ea.avg_surprise_pct)) parts.push(`평균 ${pct(ea.avg_surprise_pct, 1)}`);
      if (isNum(ea.avg4_surprise_pct)) parts.push(`4분기 평균 ${pct(ea.avg4_surprise_pct, 1)}`);
      if (isNum(ea.beat_count) && isNum(ea.total)) parts.push(`비트 ${ea.beat_count}/${ea.total}`);
      else if (isNum(ea.beats) && isNum(ea.quarters)) parts.push(`4분기 비트 ${ea.beats}/${ea.quarters}`);
      if (parts.length) h.push(row(isTicker ? '실적 서프라이즈' : '섹터 실적 서프라이즈', esc(parts.join(' · '))));
    }
    const ta = tsm && tsm.analyst ? tsm.analyst : null;
    if (ta) {
      const parts = [];
      if (isNum(ta.actions_30d) && ta.actions_30d > 0) parts.push(`상향 ${ta.up_30d || 0} · 하향 ${ta.down_30d || 0}`);
      if (isNum(ta.target_change_pct_30d)) parts.push(`목표가 ${pct(ta.target_change_pct_30d, 2)}`);
      if (isNum(ta.consensus_upside_pct)) parts.push(`컨센서스 여력 ${pct(ta.consensus_upside_pct, 1)}`);
      if (!parts.length) parts.push(`최근 30일 변경 0건${ta.latest_action_date ? ' (최신 기록 ' + ta.latest_action_date + ')' : ''}`);
      h.push(row('애널리스트(30일)', esc(parts.join(' · '))));
    } else if (secSm && secSm.analyst) {
      const a = secSm.analyst;
      const parts = [`${a.window_fallback ? '최신 ' : ''}${a.window_days || 30}일 상향 ${a.up || 0} · 하향 ${a.down || 0}`];
      if (isNum(a.target_change_pct)) parts.push(`목표가 ${pct(a.target_change_pct, 2)}`);
      h.push(row('섹터 애널리스트', esc(parts.join(' · '))));
    }
    return h.join('');
  }

  function zoneKind(v) {
    if (!isNum(v)) return '';
    return v >= 0 && v <= 10 ? 'pos zone' : (v >= 0 ? 'pos' : 'neg');
  }

  function highText(s) {
    const up = isNum(s.toHigh) ? s.toHigh : upsideToHigh(s.fromHigh);
    return !isNum(up) ? '—' : (up < 0.5 ? '신고가' : pct(up));
  }

  function highTitle(s) {
    const up = isNum(s.toHigh) ? s.toHigh : upsideToHigh(s.fromHigh);
    if (!isNum(up)) return '';
    return `52주 전고점${isNum(s.high52) ? ` ${money(s.high52)}` : ''}까지 ${up < 0.5 ? '신고가' : pct(up)} 여력 (고점 대비 ${pct(s.fromHigh)})`;
  }

  function trendBadges(s) {
    const tip = highTitle(s);
    return `<div class="badges trend">` +
      (isNum(s.d150) ? badge('150선', pct(s.d150), zoneKind(s.d150)) : '') +
      (isNum(s.w150) ? badge('주150', pct(s.w150), zoneKind(s.w150)) : '') +
      (isNum(s.w300) ? badge('주300', pct(s.w300), zoneKind(s.w300)) : '') +
      `<span class="badge hi"${tip ? ` title="${esc(tip)}"` : ''}><i>전고점</i>${esc(highText(s))}</span>` +
      `</div>`;
  }

  function exitBadges(s) {
    const ex = s.exits || [];
    if (!ex.length) return '';
    return `<div class="exits">` + ex.map((x) => {
      const k = x.tone === 'cut' ? 'cut' : (x.tone === 'hot' ? 'hot' : 'warm');
      return `<span class="badge ${k}" title="${esc(x.tip || '')}">${esc(x.text)}</span>`;
    }).join('') + `</div>`;
  }

  function stopLine(s) {
    if (!isNum(s.stop8) && !isNum(s.stop10)) return '';
    return `<p class="stop-line">🛡️ 매수 단가 기준 손절 참고: <b>-8% ${money(s.stop8)} · -10% ${money(s.stop10)}</b></p>`;
  }

  function priceBadges(s) {
    const liveTip = s.live ? ` title="${esc(s.live)} 실시간 시세로 다시 계산한 값"` : '';
    return `<span class="badge${s.live ? ' liveq' : ''}"${liveTip}><i>현재가</i><b>${money(s.price)}</b></span>` +
      `<span class="badge ${cls(s.change)}"><i>오늘</i><b>${pct(s.change)}</b></span>`;
  }

  function sigHTML(s, inline) {
    const sg = s && s.signal;
    if (!sg || !sg.label) return '';
    const up = sg.dir === 'up';
    const tri = up ? '▲' : '▼';
    const ma = sigMA(sg, inline);
    if (inline) {
      return `<span class="sig-inline ${up ? 'up' : 'down'}" title="${esc(sg.why || '')}">${tri} ${esc(sg.label)}</span>${ma}`;
    }
    return `<div class="sig-row">` +
      `<span class="sig-big ${up ? 'up' : 'down'}" title="${esc(sg.why || '')}">` +
      `<span class="tri">${tri}</span><span class="lb">${esc(sg.label)}</span></span>${ma}` +
      (sg.why ? `<span class="sig-why">${esc(sg.why)}</span>` : '') +
      `</div>`;
  }

  function sigMA(sg, small) {
    if (!sg || !sg.ma) return '';
    const parts = String(sg.ma).split(' ');
    const pv = parts.length > 1 ? parts.pop() : '';
    const lab = parts.join(' ');
    const m = /(\d+)/.exec(pv);
    const side = sg.side === '저항' ? '저항' : (sg.side === '지지' ? '지지' : '');
    const near = m && parseInt(m[1], 10) >= 95;
    const tone = side === '저항' ? ' res' : (near ? ' near' : '');
    const tip = `가장 가까운 핵심 이평선 — ${sg.ma} 근접 (100% = 선에 딱 붙음)` +
      (side ? ` · ${side === '지지' ? '선 위에서 내려와 받치는 지지 테스트' : '선 아래에서 올라와 막히는 저항 테스트'}` : '');
    return `<span class="sig-ma${tone}${small ? ' sm' : ''}" title="${esc(tip)}">` +
      (lab ? `<i>${esc(lab)}</i>` : '') + `<b>${esc(pv)}</b>` +
      (side ? `<em class="sr">${side}</em>` : '') + `</span>`;
  }

  function kvRow(k, v) { return `<div><span>${esc(k)}</span><b>${v}</b></div>`; }

  function cardHTML(s) {
    const up = isNum(s.ret12m) ? s.ret12m >= 0 : true;
    const sparkVals = (s.spark && s.spark.length) ? s.spark : (isNum(s.price) ? [s.price * 0.9, s.price] : null);
    const h = [];
    h.push(`<article class="stock-card" data-ticker="${esc(s.ticker)}" data-search="${esc(`${s.ticker} ${s.name} ${s.sector}`.toLowerCase())}" tabindex="0" role="button" aria-expanded="false">`);
    h.push(`<div class="sc-top">`);
    h.push(`<div class="rank">${esc(s.rank)}</div>`);
    h.push(`<div class="sc-id">`);
    h.push(`<div class="sc-ticker"><b>${esc(s.ticker)}</b><span class="sc-name">${esc(s.name)}</span></div>`);
    h.push(`<div class="sc-sector">${esc(s.sector)}${s.industry ? ` · ${esc(s.industry)}` : ''}</div>`);
    h.push(`</div>`);
    h.push(`<div class="sc-score"><b>${num(s.score)}</b><span>종합</span></div>`);
    h.push(`</div>`);
    h.push(sparkSVG(sparkVals, up));
    h.push(sigHTML(s));
    h.push(trendBadges(s));
    h.push(`<div class="badges">`);
    h.push(badge('EPS', pct(s.eps), isNum(s.eps) ? (s.eps > 0 ? 'pos' : 'neg') : ''));
    h.push(badge('RSI', num(s.rsi, 1), isNum(s.rsi) && s.rsi >= 40 && s.rsi <= 65 ? 'blue' : ''));
    h.push(badge('300선', pct(s.d300), zoneKind(s.d300)));
    h.push(badge('1년', pct(s.ret12m), isNum(s.ret12m) ? (s.ret12m >= 0 ? 'pos' : 'neg') : ''));
    h.push(badge('PER', isNum(s.pe) ? `${num(s.pe, 1)}배` : '—', isNum(s.pe) && s.pe >= 60 ? 'neg' : ''));
    h.push(priceBadges(s));
    h.push(optBadge(s));
    h.push(earnSoonBadge(s));
    h.push(crossBadges(s));
    h.push(`</div>`);
    h.push(exitBadges(s));
    h.push(`<p class="reason">${esc(s.reason || '')}</p>`);
    if (s.warns && s.warns.length) h.push(`<p class="warn">${esc(s.warns.join(' · '))}</p>`);
    h.push(`<div class="sc-more">`);
    h.push(`<div class="subs">`);
    for (const [k, v] of [['퀄리티', s.q], ['모멘텀', s.m], ['어닝', s.e]]) {
      h.push(`<div class="sub-bar"><div class="lb"><span>${k}</span><b>${num(v, 1)}</b></div><div class="track"><i style="width:${Math.max(0, Math.min(100, v || 0))}%"></i></div></div>`);
    }
    h.push(`</div>`);
    h.push(`<div class="kv">`);
    h.push(kvRow('EPS 예상/실제', `${isNum(s.epsEst) ? s.epsEst : '—'} / ${isNum(s.epsAct) ? s.epsAct : '—'}`));
    h.push(kvRow('실적 발표일', esc(s.reportDate || '—')));
    h.push(kvRow('150일선 이격', pct(s.d150)));
    h.push(kvRow('150주선 이격', pct(s.w150)));
    h.push(kvRow('300주선 이격', pct(s.w300)));
    h.push(kvRow('52주 고점 대비', pct(s.fromHigh)));
    h.push(kvRow('전고점까지 여력', esc(highText(s))));
    h.push(kvRow('목표가 여력', pct(s.upside)));
    h.push(kvRow('ROE', pct(s.roe)));
    h.push(kvRow('다음 실적', esc(earnDateText(s))));
    h.push(optKvRow(s));
    h.push(kvRow('정배열', s.align ? '150>300' : (s.above300 ? '300선 위' : '—')));
    h.push(crossKvRows(s));
    h.push(`</div>`);
    h.push(stopLine(s));
    h.push(`<p class="more-hint">카드를 다시 누르면 접혀요.</p>`);
    h.push(`</div>`);
    h.push(`</article>`);
    return h.join('');
  }

  function starsHTML(star) {
    if (!star) return '';
    const n = isNum(star.stars) ? star.stars : 0;
    const full = Math.floor(n + 1e-9);
    const half = (n - full) >= 0.5;
    let s = '';
    for (let i = 0; i < full; i++) s += '★';
    if (half) s += '☆';
    for (let j = full + (half ? 1 : 0); j < 5; j++) s += '☆';
    return `<span class="stars">${s}</span><b class="num snum">${n.toFixed(1)}/5</b>` +
      `<span class="slb">${esc(star.label || '')}</span>`;
  }

  function checksHTML(star) {
    if (!star || !star.parts) return '';
    return star.parts.map((p) => {
      const k = p.v >= 1 ? 'on' : (p.v >= 0.5 ? 'half' : '');
      const mark = p.v >= 1 ? '✔ ' : (p.v >= 0.5 ? '△ ' : '✕ ');
      const label = `${mark}${p.s || String(p.k || '').split(' ')[0]} ${p.d || ''}`;
      return `<span class="chk ${k}" title="${esc(p.k)}">${esc(label)}</span>`;
    }).join('');
  }

  function recCardHTML(s) {
    const h = [];
    h.push(`<article class="stock-card rec-card" data-ticker="${esc(s.ticker)}" data-search="${esc(`${s.ticker} ${s.name} ${s.sector}`.toLowerCase())}" tabindex="0" role="button" aria-expanded="false">`);
    h.push(`<div class="sc-top">`);
    h.push(`<div class="rank">${esc(s.rank)}</div>`);
    h.push(`<div class="sc-id">`);
    h.push(`<div class="sc-ticker"><b>${esc(s.ticker)}</b><span class="sc-name">${esc(s.name)}</span></div>`);
    h.push(`<div class="sc-sector">${esc(s.sector)}${s.industry ? ` · ${esc(s.industry)}` : ''}</div>`);
    h.push(`</div>`);
    h.push(`<div class="sc-score"><b>${num(s.pick)}</b><span>균형</span></div>`);
    h.push(`</div>`);
    h.push(`<div class="star-line">${starsHTML(s.star)}</div>`);
    h.push(sigHTML(s));
    h.push(trendBadges(s));
    h.push(`<div class="badges">`);
    h.push(badge('EPS', pct(s.eps), isNum(s.eps) ? (s.eps > 0 ? 'pos' : 'neg') : ''));
    h.push(badge('RSI', num(s.rsi, 1), isNum(s.rsi) && s.rsi >= 40 && s.rsi <= 55 ? 'blue' : ''));
    h.push(badge('300선', pct(s.d300), zoneKind(s.d300)));
    h.push(badge('PER', isNum(s.pe) ? `${num(s.pe, 1)}배` : '—', isNum(s.pe) && s.pe <= 20 ? 'pos' : (isNum(s.pe) && s.pe >= 40 ? 'neg' : '')));
    h.push(priceBadges(s));
    h.push(optBadge(s));
    h.push(earnSoonBadge(s));
    h.push(crossBadges(s));
    h.push(`</div>`);
    h.push(exitBadges(s));
    h.push(`<div class="checks">${checksHTML(s.star)}</div>`);
    h.push(`<p class="reason">${esc(s.why || '')}</p>`);
    h.push(`<p class="entry">진입: ${esc(s.entry || '—')}</p>`);
    if (s.caution) h.push(`<p class="warn">${esc(s.caution)}</p>`);
    h.push(`<div class="sc-more">`);
    h.push(`<div class="kv">`);
    h.push(kvRow('균형 점수', `${num(s.pick)} / 100`));
    h.push(kvRow('별점', `${isNum(s.star && s.star.stars) ? s.star.stars.toFixed(1) : '—'} / 5`));
    h.push(kvRow('퀀트 종합', num(s.score)));
    h.push(kvRow('실적 서프라이즈', pct(s.eps)));
    h.push(kvRow('EPS 예상/실제', `${isNum(s.epsEst) ? s.epsEst : '—'} / ${isNum(s.epsAct) ? s.epsAct : '—'}`));
    h.push(kvRow('PER / 예상', `${num(s.pe, 1)} / ${num(s.peFwd, 1)}`));
    h.push(kvRow('150일선 이격', pct(s.d150)));
    h.push(kvRow('150주선 이격', pct(s.w150)));
    h.push(kvRow('300주선 이격', pct(s.w300)));
    h.push(kvRow('52주 고점 대비', pct(s.fromHigh)));
    h.push(kvRow('전고점까지 여력', esc(highText(s))));
    h.push(kvRow('목표가 여력', pct(s.upside)));
    h.push(kvRow('ROE', pct(s.roe)));
    h.push(kvRow('1년 수익률', pct(s.ret12m)));
    h.push(kvRow('다음 실적', esc(earnDateText(s))));
    h.push(optKvRow(s));
    h.push(crossKvRows(s));
    h.push(`</div>`);
    h.push(stopLine(s));
    h.push(`<div class="subs" style="margin-top:9px">`);
    const bd = s.breakdown || {};
    for (const [k, v] of [['퀀트', bd.quant], ['실적', bd.earnings], ['밸류', bd.value], ['진입', bd.entry]]) {
      h.push(`<div class="sub-bar"><div class="lb"><span>${k}</span><b>${num(v, 1)}/25</b></div><div class="track"><i style="width:${Math.max(0, Math.min(100, (v || 0) * 4))}%"></i></div></div>`);
    }
    h.push(`</div>`);
    if (s.cautions && s.cautions.length > 1) h.push(`<p class="warn">추가 유의: ${esc(s.cautions.slice(1).join(' · '))}</p>`);
    h.push(`</div>`);
    h.push(`</article>`);
    return h.join('');
  }

  function timingCardHTML(s) {
    const g = s.group;
    const up = isNum(s.ret12m) ? s.ret12m >= 0 : true;
    const h = [];
    h.push(`<article class="stock-card tcard g-${esc(g)}" data-ticker="${esc(s.ticker)}" data-search="${esc(`${s.ticker} ${s.name} ${s.sector}`.toLowerCase())}" tabindex="0" role="button" aria-expanded="false">`);
    h.push(`<div class="sc-top">`);
    h.push(`<div class="rank">${esc(s.rank)}</div>`);
    h.push(`<div class="sc-id">`);
    h.push(`<div class="sc-ticker"><b>${esc(s.ticker)}</b><span class="sc-name">${esc(s.name)}</span></div>`);
    h.push(`<div class="sc-sector">${esc(s.sector)}${s.industry ? ` · ${esc(s.industry)}` : ''}</div>`);
    h.push(`</div>`);
    h.push(`<div class="sc-score"><b>${num(s.score)}</b><span>종합</span></div>`);
    h.push(`</div>`);
    h.push(sparkSVG(s.spark, up));
    h.push(sigHTML(s));
    h.push(trendBadges(s));
    h.push(`<div class="badges">`);
    h.push(badge('EPS', pct(s.eps), isNum(s.eps) ? (s.eps > 0 ? 'pos' : 'neg') : ''));
    h.push(badge('RSI', num(s.rsi, 1), isNum(s.rsi) && s.rsi >= 62 ? 'neg' : (isNum(s.rsi) && s.rsi <= 55 ? 'blue' : '')));
    h.push(badge('300선', pct(s.d300), zoneKind(s.d300)));
    h.push(badge('PER', isNum(s.pe) ? `${num(s.pe, 1)}배` : '—', ''));
    h.push(priceBadges(s));
    h.push(optBadge(s));
    h.push(earnSoonBadge(s));
    h.push(crossBadges(s));
    h.push(`</div>`);
    h.push(exitBadges(s));
    h.push(`<p class="why">${esc(s.why)}</p>`);
    h.push(`<span class="act act-${esc(g)}">${esc(s.action)}</span>`);
    h.push(`<div class="sc-more">`);
    h.push(`<div class="kv">`);
    h.push(kvRow('150일선 이격', pct(s.d150)));
    h.push(kvRow('150주선 이격', pct(s.w150)));
    h.push(kvRow('300주선 이격', pct(s.w300)));
    h.push(kvRow('52주 고점 대비', pct(s.fromHigh)));
    h.push(kvRow('전고점까지 여력', esc(highText(s))));
    h.push(kvRow('1년 수익률', pct(s.ret12m)));
    h.push(kvRow('종합 점수', num(s.score)));
    h.push(kvRow('다음 실적', esc(earnDateText(s))));
    h.push(optKvRow(s));
    h.push(crossKvRows(s));
    h.push(`</div>`);
    h.push(stopLine(s));
    h.push(`<p class="more-hint">카드를 다시 누르면 접혀요.</p>`);
    h.push(`</div>`);
    h.push(`</article>`);
    return h.join('');
  }

  function sellRowHTML(s) {
    const tags = (s.tags || []).map((t) => `<span class="tag ${t === '과열' ? 'hot' : 'brk'}">${esc(t)}</span>`).join('');
    const exTags = (s.exits || []).map((x) => `<span class="tag ${x.tone === 'cut' ? 'brk' : 'hot'}" title="${esc(x.tip || '')}">${esc(x.text)}</span>`).join('');
    return `<div class="all-row trow" data-ticker="${esc(s.ticker)}" data-search="${esc(`${s.ticker} ${s.name} ${s.sector}`.toLowerCase())}">` +
      `<div class="all-rank">${esc(s.rank)}</div>` +
      `<div class="all-main">` +
      `<div class="all-tk">${esc(s.ticker)}<span>${esc(s.name)}</span></div>` +
      `<div class="all-meta">${sigHTML(s, true)}${exTags}${tags}${esc(s.why)}</div>` +
      `</div>` +
      `<div class="trow-r"><b>${num(s.rsi, 1)}</b><span>RSI</span></div>` +
      `</div>`;
  }

  function rowHTML(s) {
    const o = optOf(s);
    const ed = earnDaysOf(s);
    const soon = isNum(ed) && ed >= 0 && ed <= EARNINGS_SOON_DAYS ? ` · 실적 <b>${ed === 0 ? 'D-DAY' : `D-${ed}`}</b>` : '';
    const meta = `EPS <b>${pct(s.eps)}</b> · RSI <b>${num(s.rsi, 1)}</b> · 300선 <b>${pct(s.d300)}</b> · 1년 <b>${pct(s.ret12m)}</b> · PER <b>${isNum(s.pe) ? num(s.pe, 1) : '—'}</b>`
      + (o ? ` · 예상변동 <b>±${num(o.expectedMovePct, 1)}%</b>` : '') + soon;
    const exTags = (s.exits || []).map((x) => `<span class="tag ${x.tone === 'cut' ? 'brk' : 'hot'}" title="${esc(x.tip || '')}">${esc(x.text)}</span>`).join('');
    return `<div class="all-row" data-ticker="${esc(s.ticker)}" data-search="${esc(`${s.ticker} ${s.name} ${s.sector}`.toLowerCase())}" tabindex="0" role="button">` +
      `<div class="all-rank">${esc(s.rank)}</div>` +
      `<div class="all-main">` +
      `<div class="all-tk">${esc(s.ticker)}<span>${esc(s.name)}</span></div>` +
      `<div class="all-meta">${sigHTML(s, true)}${exTags}${meta}</div>` +
      `</div>` +
      `<div class="all-score">${num(s.score)}</div>` +
      `</div>`;
  }

  function rowDetailHTML(s, kind) {
    const align = (s.above150 && s.above300) ? '150·300 정배열' : (s.above300 ? '300선 위' : '300선 아래');
    const up = isNum(s.ret12m) ? s.ret12m >= 0 : true;
    const h = [];
    h.push(`<div class="trow-detail ${kind || 'plain'}" data-for="${esc(s.ticker)}">`);
    h.push(sparkSVG(s.spark, up));
    h.push(`<div class="kv">`);
    h.push(kvRow('현재가', money(s.price)));
    h.push(kvRow('오늘', pct(s.change)));
    h.push(kvRow('RSI', num(s.rsi, 1)));
    h.push(kvRow('300일선 이격', pct(s.d300)));
    h.push(kvRow('150일선 이격', pct(s.d150)));
    h.push(kvRow('150주선 이격', pct(s.w150)));
    h.push(kvRow('300주선 이격', pct(s.w300)));
    h.push(kvRow('52주 고점 대비', pct(s.fromHigh)));
    h.push(kvRow('전고점까지 여력', esc(highText(s))));
    h.push(kvRow('EPS 서프라이즈', pct(s.eps)));
    h.push(kvRow('1년 수익률', pct(s.ret12m)));
    h.push(kvRow('PER', isNum(s.pe) ? `${num(s.pe, 1)}배` : '—'));
    h.push(kvRow('다음 실적', esc(earnDateText(s))));
    h.push(optKvRow(s));
    h.push(kvRow('이동평균 배열', esc(align)));
    h.push(kvRow('종합 점수', num(s.score)));
    h.push(crossKvRows(s));
    h.push(`</div>`);
    if (s.signal && s.signal.why) h.push(`<p class="why">${esc(s.signal.why)}</p>`);
    else if (s.why) h.push(`<p class="why">${esc(s.why)}</p>`);
    h.push(exitBadges(s));
    h.push(stopLine(s));
    h.push(`</div>`);
    return h.join('');
  }

  /* ───────────── 렌더: 메타·배지 ───────────── */
  function livePillHTML() {
    if (state.liveBusy) {
      return `<span class="pill liveq"><i class="dot live"></i>⚡ ${esc(state.liveBusy)}</span>`;
    }
    const lv = state.live;
    if (!lv) return '';
    const tip = lv.mode === 'price'
      ? `CNBC 현재가 ${lv.count}종목만 반영 (${lv.elapsed}초) — 이평선·신호는 기준일 값`
      : `${lv.count}종목의 현재가·이평선 근접도·신호를 다시 계산 (${lv.elapsed}초)`;
    return `<span class="pill liveq" title="${esc(tip)}"><i class="dot live"></i>⚡ 실시간 반영 완료 · ${esc(lv.at)} · ${esc(lv.count)}종목${lv.mode === 'price' ? ' (가격만)' : ''}</span>`;
  }

  function renderMeta() {
    const d = state.data || {};
    const m = d.meta || {};
    const el = $('#metaRow');
    if (!el) return;
    el.innerHTML =
      crashPillHTML() +
      `<span class="pill">기준일 <b class="num" style="margin-left:4px;color:var(--text)">${esc(m.as_of || '—')}</b></span>` +
      `<span class="pill">${esc((m.generated_at || '—').replace(' KST', ''))} 갱신</span>` +
      `<span class="pill">통과 <b class="num" style="margin-left:4px;color:var(--pos)">${esc(state.rows.length)}</b> / ${esc(m.count || state.stocks.length)}종목</span>` +
      livePillHTML() +
      `<span class="pill"><i class="dot live"></i>Yahoo Finance</span>`;
    const fa = $('#footAsOf');
    if (fa) fa.textContent = m.as_of || '—';
    document.title = `퀀트투자 · 지금 살 자리 (${m.as_of || ''})`;
  }

  function renderTabBadges() {
    const set = (id, v) => { const el = $(id); if (el) el.textContent = isNum(v) ? v : '—'; };
    set('#badgeBrief', state.rows.length);
    set('#badgeRecs', state.recs ? state.recs.count : null);
    const c = state.timing ? state.timing.counts : null;
    set('#badgeBuy', c ? c.buy : null);
    set('#badgeWarn', c ? c.warn : null);
    set('#badgeSell', c ? c.sell : null);
  }

  /* ───────────── 렌더: 브리핑 코멘트 ───────────── */
  function renderNote(note) {
    const card = $('#noteCard');
    if (!card) return;
    if (!note) { card.style.display = 'none'; return; }
    card.style.display = '';
    $('#noteDate').textContent = note.date ? `${note.date} 기준` : '';
    $('#noteTitle').textContent = note.title || '오늘의 퀀트 브리핑';
    $('#noteSummary').innerHTML = esc(note.summary || '').replace(/(\d+종목)/g, '<strong>$1</strong>');
    $('#noteBody').textContent = note.body || '';
    $('#noteItems').innerHTML = (note.items || []).map((it) =>
      `<li>${it.ticker ? `<span class="tk">${esc(it.ticker)}</span>` : ''}<span>${esc(it.text)}</span></li>`).join('');
    const c = note.caution || '';
    $('#noteCaution').textContent = c;
    $('#noteCaution').style.display = c ? '' : 'none';
  }

  function renderHistory(hist, count) {
    const el = $('#noteHistory');
    const wrap = $('#noteHistoryWrap');
    if (!el || !wrap) return;
    if (!hist || !hist.length) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    $('#historyCount').textContent = `(${Math.max(0, count - 1)}건)`;
    el.innerHTML = hist.map((h) =>
      `<div class="hist-item">` +
      `<div class="hist-date">${esc(h.date)}</div>` +
      `<div class="hist-title">${esc(h.title)}</div>` +
      `<div class="hist-body">${esc(h.summary || h.body || '')}</div>` +
      `</div>`).join('');
  }

  /* ───────────── 렌더: 통계 ───────────── */
  function renderStats() {
    const c = state.timing.counts;
    const top = state.top[0];
    const cells = [
      { k: '조건 통과', v: state.rows.length, s: '종목', cls: 'accent' },
      { k: '전체 유니버스', v: c.universe, s: '종목', cls: '' },
      { k: '🟢 매수 타점', v: c.buy, s: '종목', cls: 'st-buy', g: 'buy' },
      { k: '🟡 익절 접근', v: c.warn, s: '종목', cls: 'st-warn', g: 'warn' },
      { k: '🔴 매도·이탈', v: c.sell, s: `과열 ${c.sellHot} · 이탈 ${c.sellBroken}`, cls: 'st-sell', g: 'sell' },
      { k: '1위 종합점수', v: top ? top.ticker : '—', s: top ? `${num(top.score)}점` : '', cls: '' },
    ];
    $('#statGrid').innerHTML = cells.map((x) => {
      const tap = !!x.g;
      return `<div class="stat ${x.cls}${tap ? ' clickable" data-group="' + x.g + '" role="button" tabindex="0"' : '"'}>` +
        `<div class="k">${esc(x.k)}</div>` +
        `<div class="v">${esc(x.v)}${x.s ? `<small>${esc(x.s)}</small>` : ''}</div>` +
        (tap ? `<div class="tap">→ 이 그룹 보기</div>` : '') +
        `</div>`;
    }).join('');

    $('#critList').innerHTML = CRITERIA.map((c2) => `<span class="crit">✔ ${esc(c2)}</span>`).join('');
    const ec = $('#exitCrit');
    if (ec) ec.innerHTML = EXIT_CRITERIA.map((x) => `<span class="crit">${esc(x)}</span>`).join('');
  }

  /* ───────────── 렌더: TOP · 섹터 · 전체 목록 ───────────── */
  function renderTop() {
    const grid = $('#topGrid');
    if (!grid) return;
    grid.innerHTML = state.top.map(cardHTML).join('') || '<div class="empty">조건을 통과한 종목이 없습니다.</div>';
  }

  function renderSectors() {
    const secs = state.sectors;
    const max = secs.reduce((a, s) => Math.max(a, s.count), 0);
    const sum = $('#sectorSum');
    if (sum) sum.textContent = `${state.rows.length}종목 · ${secs.length}개 섹터`;
    const bars = $('#sectorBars');
    if (!bars) return;
    bars.innerHTML = secs.map((s) => {
      const w = max ? Math.max(4, Math.round(s.count / max * 100)) : 0;
      return `<div class="sector-row">` +
        `<div class="sector-name">${esc(s.name)}</div>` +
        `<div class="sector-track"><i style="width:${w}%"></i></div>` +
        `<div class="sector-cnt">${esc(s.count)}<em>${esc(s.share)}%</em></div>` +
        `</div>`;
    }).join('') || '<div class="empty">집계할 종목이 없습니다.</div>';
  }

  function renderAll() {
    const list = $('#allList');
    if (!list) return;
    const rows = state.top.concat(state.rest);
    list.innerHTML = rows.map(rowHTML).join('') || '<div class="empty">조건을 통과한 종목이 없습니다.</div>';
    applyFilter();
  }

  function applyFilter() {
    const q = ($('#search') && $('#search').value || '').trim().toLowerCase();
    let shown = 0;
    $$('#allList .all-row').forEach((el) => {
      const hit = !q || (el.getAttribute('data-search') || '').indexOf(q) !== -1;
      el.style.display = hit ? '' : 'none';
      if (hit) shown++;
    });
    const total = state.top.length + state.rest.length;
    const el = $('#allCount');
    if (el) el.textContent = q ? `${shown} / ${total}종목` : `${total}종목`;
    closeRowDetail();
  }

  /* ───────────── 렌더: 종목 추천 ───────────── */
  function renderRecs() {
    const recs = state.recs;
    const grid = $('#recGrid');
    if (!recs || !recs.stocks.length) {
      if (grid) grid.innerHTML = '<div class="empty">추천 후보를 계산하지 못했어요.</div>';
      const c = $('#recCnt');
      if (c) c.textContent = '0';
      return;
    }
    const m = (state.data.meta || {});
    $('#recStamp').textContent = `${m.as_of || ''} 기준 · 후보 ${recs.pool}종목`;
    $('#recCnt').textContent = `${recs.count}종목`;
    const top = recs.stocks[0];
    $('#recLede').innerHTML = `오늘은 <strong>${esc(recs.count)}종목</strong>을 골랐어요. 가장 앞선 건 <strong>${esc(top.ticker)}</strong> — ` +
      `★ ${num(top.star && top.star.stars)}/5 (${esc((top.star && top.star.label) || '')}), 균형 점수 ${num(top.pick)}점입니다.`;
    $('#recCrit').innerHTML = recs.criteria.map((c) => `<span class="crit">${esc(c)}</span>`).join('');
    grid.innerHTML = recs.stocks.map(recCardHTML).join('');
  }

  /* ───────────── 렌더: 매매 타이밍 ───────────── */
  function renderTiming() {
    const tg = state.timing;
    if (!tg) return;
    const g = tg.groups, c = tg.counts;
    const m = state.data.meta || {};
    $('#timingStamp').textContent = `${m.as_of || ''} 기준` + (state.live ? ` · ⚡${state.live.at} 재계산` : '');
    $('#timingLede').innerHTML = `전체 ${esc(c.universe)}종목 중 <strong>${esc(c.total)}종목</strong>이 매매 경계에 걸렸어요 — ` +
      `매수 타점 <strong>${esc(c.buy)}</strong>, 익절 접근 <strong>${esc(c.warn)}</strong>, 매도·이탈 <strong>${esc(c.sell)}</strong>종목입니다.`;

    const cells = [
      { k: '🟢 매수 타점', v: c.buy, s: '종목', cls: 'st-buy', g: 'buy' },
      { k: '🟡 익절 접근', v: c.warn, s: '종목', cls: 'st-warn', g: 'warn' },
      { k: '🔴 매도·이탈', v: c.sell, s: `과열 ${c.sellHot} · 이탈 ${c.sellBroken}`, cls: 'st-sell', g: 'sell' },
      { k: '🎯 한박자 선행', v: c.lead, s: '통과 · 브리핑 탭', cls: 'accent', act: 'brief' },
    ];
    $('#timingStats').innerHTML = cells.map((x) => {
      const attr = x.g ? `data-group="${x.g}"` : `data-act="${x.act}"`;
      const tap = x.g ? '→ 이 그룹만' : '→ 브리핑 보기';
      return `<div class="stat ${x.cls} clickable" ${attr} role="button" tabindex="0">` +
        `<div class="k">${esc(x.k)}</div>` +
        `<div class="v">${esc(x.v)}${x.s ? `<small>${esc(x.s)}</small>` : ''}</div>` +
        `<div class="tap">${esc(tap)}</div>` +
        `</div>`;
    }).join('');

    $('#segBuy').textContent = `${c.buy}종목`;
    $('#segWarn').textContent = `${c.warn}종목`;
    $('#segSell').textContent = `${c.sell}종목`;
    $('#timingCrit').innerHTML = tg.criteria.map((x) => `<span class="crit">${esc(x)}</span>`).join('');
    const tec = $('#timingExitCrit');
    if (tec) tec.innerHTML = tg.exitCriteria.map((x) => `<span class="crit">${esc(x)}</span>`).join('');
    $('#cntBuy').textContent = c.buy;
    $('#cntWarn').textContent = c.warn;
    $('#cntSell').textContent = c.sell;
    $('#sellHint').textContent = `과열 ${c.sellHot} · 이탈 ${c.sellBroken} · RSI 높은 순`;

    $('#buyGrid').innerHTML = g.buy.map(timingCardHTML).join('') || '<div class="empty">오늘은 매수 타점 종목이 없습니다.</div>';
    $('#warnGrid').innerHTML = g.warn.map(timingCardHTML).join('') || '<div class="empty">오늘은 익절 접근 종목이 없습니다.</div>';
    $('#sellList').innerHTML = g.sell.map(sellRowHTML).join('') || '<div class="empty">오늘은 매도·이탈 신호 종목이 없습니다.</div>';
    applyTimingView();
  }

  function renderSellDetail() {
    $$('#sellList .trow-detail').forEach((el) => el.remove());
    if (!state.selected) return;
    const list = state.timing.groups.sell || [];
    const s = list.find((x) => x.ticker === state.selected);
    if (!s) return;
    const row = $$('#sellList .all-row').find((el) => el.getAttribute('data-ticker') === state.selected);
    if (!row || row.style.display === 'none') return;
    row.insertAdjacentHTML('afterend', rowDetailHTML(s, 'plain'));
    row.classList.add('sel');
  }

  function applyTimingView() {
    const q = ($('#tsearch') && $('#tsearch').value || '').trim().toLowerCase();
    const groups = [
      { key: 'buy', sec: '#secBuy', sel: '#buyGrid .stock-card', more: '#buyMore', cnt: '#cntBuy', preview: BUY_PREVIEW, expanded: state.buyExpanded },
      { key: 'warn', sec: '#secWarn', sel: '#warnGrid .stock-card', more: '#warnMore', cnt: '#cntWarn', preview: WARN_PREVIEW, expanded: state.warnExpanded },
      { key: 'sell', sec: '#secSell', sel: '#sellList .all-row', more: '#sellMore', cnt: '#cntSell', preview: SELL_PREVIEW, expanded: state.sellExpanded },
    ];
    let hitTotal = 0, shownNow = 0;
    groups.forEach((G) => {
      const items = $$(G.sel);
      const hits = [];
      items.forEach((el) => {
        const hay = (el.getAttribute('data-search') || el.textContent || '').toLowerCase();
        const hit = !q || hay.indexOf(q) !== -1;
        if (hit) hits.push(el);
        el.style.display = 'none';
      });
      hitTotal += hits.length;
      const show = q ? hits.length > 0 : G.key === state.timingGroup;
      const secEl = $(G.sec);
      if (secEl) secEl.hidden = !show;
      if (!show) return;

      const limit = (q || G.expanded) ? hits.length : G.preview;
      hits.forEach((el, i) => { el.style.display = i < limit ? '' : 'none'; });
      const more = $(G.more);
      if (more) {
        if (!q && hits.length > G.preview) {
          more.hidden = false;
          more.textContent = G.expanded ? '접기' : `＋ 나머지 ${hits.length - limit}종목 더 보기`;
        } else {
          more.hidden = true;
        }
      }
      const cntEl = $(G.cnt);
      if (cntEl) {
        const total = state.timing.groups[G.key].length;
        cntEl.textContent = q ? `${hits.length} / ${items.length}` : (items.length < total ? `${items.length} / ${total}` : String(items.length));
      }
      if (G.key === state.timingGroup) shownNow = Math.min(hits.length, limit);
    });

    const hint = $('#tsearchHint');
    if (hint) {
      hint.textContent = q
        ? `“${q}” 세 그룹 합쳐 ${hitTotal}건${hitTotal ? ' — 결과가 있는 그룹만 보여 드려요' : ' — 다른 이름으로 찾아보세요'}`
        : `${GROUP_LABEL[state.timingGroup]} ${shownNow}종목 표시 중 · 위 버튼으로 그룹을 바꿔요`;
    }
    $$('#timingTabs button[data-group]').forEach((b) => {
      const on = !q && b.getAttribute('data-group') === state.timingGroup;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $$('#timingStats .stat.clickable').forEach((b) => {
      b.classList.toggle('is-on', !q && b.getAttribute('data-group') === state.timingGroup);
    });
    renderSellDetail();
  }

  /* ───────────── 탭 · 그룹 전환 ───────────── */
  function setView(v, silent) {
    if (!VIEW_NAMES[v]) v = 'brief';
    state.view = v;
    $('#viewBrief').hidden = v !== 'brief';
    $('#viewRecs').hidden = v !== 'recs';
    $('#viewTiming').hidden = v !== 'timing';
    $$('#tabs .tab').forEach((el) => {
      const on = el.getAttribute('data-view') === v;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    try { sessionStorage.setItem('qi_view', v); } catch (_) { /* ignore */ }
    if (!silent) {
      try { window.scrollTo({ top: 0, behavior: 'auto' }); } catch (_) { window.scrollTo(0, 0); }
    }
  }

  function jumpTo(sel) {
    const el = $(sel);
    if (!el) return;
    const y = el.getBoundingClientRect().top + (window.pageYOffset || document.documentElement.scrollTop || 0) - 8;
    try { window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' }); } catch (_) { window.scrollTo(0, Math.max(0, y)); }
  }

  function setTimingGroup(k, noJump) {
    if (!['buy', 'warn', 'sell'].includes(k)) return;
    state.timingGroup = k;
    try { sessionStorage.setItem('qi_tgroup', k); } catch (_) { /* ignore */ }
    const inp = $('#tsearch');
    if (inp && inp.value) inp.value = '';
    applyTimingView();
    if (!noJump) jumpTo({ buy: '#secBuy', warn: '#secWarn', sell: '#secSell' }[k]);
  }

  /* ───────────── 카드 펼침 · 행 펼침 ───────────── */
  function toggleCard(el) {
    const on = !el.classList.contains('sel');
    el.classList.toggle('sel', on);
    el.setAttribute('aria-expanded', on ? 'true' : 'false');
    state.selected = on ? el.getAttribute('data-ticker') : null;
  }

  function closeRowDetail() {
    const list = $('#allList');
    if (!list) return;
    $$('#allList .trow-detail').forEach((el) => el.remove());
    $$('#allList .all-row').forEach((el) => el.classList.remove('sel'));
  }

  function toggleAllRow(row) {
    const ticker = row.getAttribute('data-ticker');
    const wasOpen = row.classList.contains('sel');
    closeRowDetail();
    if (wasOpen) { state.selected = null; return; }
    const rows = state.top.concat(state.rest);
    const s = rows.find((x) => x.ticker === ticker);
    if (!s) return;
    row.classList.add('sel');
    row.insertAdjacentHTML('afterend', rowDetailHTML(s, 'plain'));
    state.selected = ticker;
  }

  function toggleSellRow(row) {
    const ticker = row.getAttribute('data-ticker');
    const wasOpen = row.classList.contains('sel');
    state.selected = wasOpen ? null : ticker;
    renderSellDetail();
  }

  /* ───────────── CSV ───────────── */
  function downloadCSV() {
    const rows = state.top.concat(state.rest);
    if (!rows.length) { toast('내려받을 종목이 없습니다'); return; }
    const head = ['순위', '티커', '회사명', '섹터', '종합점수', 'EPS서프라이즈%', 'RSI', '150일선%', '300일선%', '150주선%', '300주선%', '52주고점대비%', '전고점여력%', '1년수익률%', 'PER', '현재가', '오늘%', '투자시점', '매수타점', '예상변동폭%', '실적D-N']; 
    const lines = [head.join(',')];
    const cell = (v) => (isNum(v) ? Math.round(v * 1000) / 1000 : '');
    rows.forEach((s) => {
      const sig = s.signal ? `${s.signal.dir === 'up' ? '▲' : '▼'} ${s.signal.label}` : '';
      lines.push([
        s.rank, s.ticker, s.name, s.sector, cell(s.score), cell(s.eps), cell(s.rsi), cell(s.d150), cell(s.d300),
        cell(s.w150), cell(s.w300), cell(s.fromHigh), cell(s.toHigh), cell(s.ret12m), cell(s.pe), cell(s.price),
        cell(s.change), sig, s.inZone ? 'O' : '',
        cell(optOf(s) ? optOf(s).expectedMovePct : null),
        isNum(earnDaysOf(s)) && earnDaysOf(s) >= 0 ? earnDaysOf(s) : '',
      ].map((v) => {
        const t = String(v == null ? '' : v);
        return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
      }).join(','));
    });
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    const asOf = (state.data.meta && state.data.meta.as_of) || 'latest';
    a.href = URL.createObjectURL(blob);
    a.download = `quant-top-${asOf}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast(`통과 ${rows.length}종목 CSV를 내려받았어요`);
  }

  /* ───────────── ⚡ 실시간 시세 반영 ─────────────
     화면에 걸린 대표 종목(⭐ 종목 추천 + 📊 한박자 선행 TOP + 🎯 매매 타이밍 그룹)의 현재가를 받아
     기준일과 같은 계산식·같은 배당 조정 기준으로 RSI·150/300일선·150/300주선 이격·
     52주 전고점 여력·▲▼ 신호·매매 분류를 다시 계산한다.
     · Yahoo 일봉 2년치 종가를 20종목씩 묶어 받는다 (프록시 여러 곳 fallback, 종목별 요청 없음)
     · 모두 막히면 CNBC 시세(현재가·전일대비·52주 고점)만 반영하고 이평선·신호는 기준일 값을 둔다. */
  const LIVE_BATCH = 20;
  const LIVE_TIMEOUT = 7000;
  const LIVE_PROXIES = [
    (u) => `https://proxy.cors.dev/${u}`,
    (u) => `https://cors.tools/proxy?url=${encodeURIComponent(u)}`,
    (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  ];
  let liveProxyIdx = 0;

  const ET_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
  const round1 = (v) => Math.round(v * 10) / 10;
  const round2 = (v) => Math.round(v * 100) / 100;
  const etDateOf = (sec) => {
    try { return ET_DATE.format(new Date(sec * 1000)); } catch (_) { return ''; }
  };
  function nowHHMM() {
    try {
      return new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    } catch (_) {
      return new Date().toTimeString().slice(0, 5);
    }
  }

  /* 지표 계산 — scripts/collect.py·미니앱 app.py 와 같은 식 (일봉 종가 기준) */
  function smaSeq(a, n) {
    if (!a || a.length < n) return null;
    let sum = 0;
    for (let i = a.length - n; i < a.length; i++) sum += a[i];
    return sum / n;
  }

  function rsiSeq(a, n = 14) {
    if (!a || a.length < n + 1) return null;
    let au = 0, ad = 0;
    for (let i = 1; i < a.length; i++) {
      const d = a[i] - a[i - 1];
      const up = d > 0 ? d : 0;
      const dn = d < 0 ? -d : 0;
      if (i === 1) { au = up; ad = dn; }
      else { au += (up - au) / n; ad += (dn - ad) / n; }
    }
    if (ad === 0) return au > 0 ? 100 : 50;
    return 100 - 100 / (1 + au / ad);
  }

  function emaSeq(a, span) {
    const alpha = 2 / (span + 1);
    const out = [a[0]];
    for (let i = 1; i < a.length; i++) out.push(alpha * a[i] + (1 - alpha) * out[i - 1]);
    return out;
  }

  function macdHistSeq(a) {
    if (!a || a.length < 35) return null;
    const e12 = emaSeq(a, 12);
    const e26 = emaSeq(a, 26);
    const line = e12.map((v, i) => v - e26[i]);
    const sig = emaSeq(line, 9);
    return line[line.length - 1] - sig[sig.length - 1];
  }

  function retSeq(a, n) {
    if (!a || a.length < n + 1) return null;
    const b = a[a.length - 1 - n];
    if (!b) return null;
    return (a[a.length - 1] / b - 1) * 100;
  }

  /* 기준일 스냅샷(base)과 같은 배당 조정 기준으로 실시간 값을 다시 계산한다.
     Yahoo 일봉은 배당 조정 전(raw) 종가라서, 기준일 시점의 raw 지표와 스냅샷 값을 비교해
     보정 계수를 만든 뒤 실시간 값에 적용힌다(그냥 raw로 계산하면 고배당 종목의
     300일선 이격이 최대 3%p 넘게 틀어진다). */
  function liveTechnicals(base, bars, meta, asOf) {
    if (!bars || bars.length < 30) return null;
    const price = isNum(meta.regularMarketPrice) && meta.regularMarketPrice > 0
      ? meta.regularMarketPrice
      : bars[bars.length - 1].c;

    let ib = bars.length - 1;
    if (asOf) {
      for (let i = bars.length - 1; i >= 0; i--) {
        if (etDateOf(bars[i].t) === asOf) { ib = i; break; }
      }
    }
    const baseCloses = bars.slice(0, ib + 1).map((b) => b.c);

    /* 오늘 봉이 이미 있으면 그 봉을 현재가로 바꾸고, 아직 없으면(장 시작 직후 등) 새 봉으로 붙인다 */
    const last = bars.length - 1;
    const lastDate = etDateOf(bars[last].t);
    const quoteDate = etDateOf(meta.regularMarketTime || 0);
    const newBar = !!(quoteDate && lastDate && quoteDate > lastDate);
    const prev = newBar ? bars[last].c : (bars.length >= 2 ? bars[last - 1].c : null);
    const live = bars.map((b) => b.c);
    if (newBar) live.push(price);
    else live[last] = price;

    const out = { price: round2(price) };
    if (isNum(prev) && prev > 0) {
      out.prevClose = round2(prev);
      out.dayChangePct = round2((price / prev - 1) * 100);
    }

    // 일봉 150일·300일선
    const raw150 = smaSeq(baseCloses, 150);
    const raw300 = smaSeq(baseCloses, 300);
    const f150 = (isNum(base.ma150) && raw150) ? base.ma150 / raw150 : 1;
    const f300 = (isNum(base.ma300) && raw300) ? base.ma300 / raw300 : 1;
    const s150 = smaSeq(live, 150);
    const s300 = smaSeq(live, 300);
    const ma150 = s150 ? s150 * f150 : null;
    const ma300 = s300 ? s300 * f300 : null;
    if (ma150) {
      out.ma150 = round2(ma150);
      out.ma150Dev = round2((price / ma150 - 1) * 100);
      out.above150 = price > ma150;
    }
    if (ma300) {
      out.ma300 = round2(ma300);
      out.ma300Dev = round2((price / ma300 - 1) * 100);
      out.above300 = price > ma300;
    }
    // 전일 300일선 이격 — 전일 종가와 전일까지의 300일선(같은 배당 보정 계수)
    const s300Prev = smaSeq(live.slice(0, -1), 300);
    const prevPx = live.length >= 2 ? live[live.length - 2] : null;
    if (s300Prev && isNum(prevPx) && prevPx > 0) {
      out.ma300DevPrev = round2((prevPx / (s300Prev * f300) - 1) * 100);
    }
    if (ma150 && ma300) out.goldenAlign = ma150 > ma300;

    // 주봉 150주·300주선 — 한 주 안에서는 선 값이 그대로라 현재가로만 다시 나눈다
    // (반올림된 선 값 대신 기준일 이격률에서 되깎아 기준일과 똑같이 떨어지게 한다)
    if (isNum(base.w150Dev) && isNum(base.price) && base.price > 0) {
      const w150v = base.price / (1 + base.w150Dev / 100);
      out.w150Dev = round2((price / w150v - 1) * 100);
      out.aboveW150 = price > w150v;
    } else if (isNum(base.w150)) {
      out.w150Dev = round2((price / base.w150 - 1) * 100);
      out.aboveW150 = price > base.w150;
    }
    if (isNum(base.w300Dev) && isNum(base.price) && base.price > 0) {
      const w300v = base.price / (1 + base.w300Dev / 100);
      out.w300Dev = round2((price / w300v - 1) * 100);
      out.aboveW300 = price > w300v;
    } else if (isNum(base.w300)) {
      out.w300Dev = round2((price / base.w300 - 1) * 100);
      out.aboveW300 = price > base.w300;
    }

    // RSI·MACD — 배당락이 만든 차이만 기준일 값에 맞춰 준다
    const rsiNow = rsiSeq(live);
    if (rsiNow != null) {
      const rsiBase = rsiSeq(baseCloses);
      const off = (isNum(base.rsi14) && rsiBase != null) ? base.rsi14 - rsiBase : 0;
      out.rsi14 = round1(clamp(rsiNow + off, 0, 100));
      const rsiPrevNow = rsiSeq(live.slice(0, -1));   // 전일(마지막 완료 봉)까지의 RSI
      if (rsiPrevNow != null) out.rsi14Prev = round1(clamp(rsiPrevNow + off, 0, 100));
    }
    const histNow = macdHistSeq(live);
    if (histNow != null) {
      const histBase = macdHistSeq(baseCloses);
      const off = (isNum(base.macdHist) && histBase != null) ? base.macdHist - histBase : 0;
      out.macdHist = round2(histNow + off);
    }

    // 1·3·6·12개월 수익률
    for (const [key, n] of [['ret2d', 2], ['ret3d', 3], ['ret5d', 5], ['ret1m', 21], ['ret3m', 63], ['ret6m', 126], ['ret12m', 252]]) {
      const a = retSeq(live, n);
      if (a == null) continue;
      const b = retSeq(baseCloses, n);
      const f = (isNum(base[key]) && b != null && (1 + b / 100) !== 0) ? (1 + base[key] / 100) / (1 + b / 100) : 1;
      out[key] = round2(((1 + a / 100) * f - 1) * 100);
    }

    // 52주 전고점 — 기준일 고점을 유지하고, 오늘 그 위로 올라가면 신고가로 올린다
    let hiImplied = null;
    if (isNum(base.fromHigh52) && isNum(base.price) && base.price > 0) {
      hiImplied = base.price / (1 + base.fromHigh52 / 100);
    } else if (isNum(base.high52)) {
      hiImplied = base.high52;
    }
    if (isNum(hiImplied)) {
      const hi = Math.max(hiImplied, price);
      out.high52 = round2(hi);
      out.fromHigh52 = round2((price / hi - 1) * 100);
    }

    /* 스파크·신호용 종가 — 기준일 스냅샷의 마지막 점만 현재가로 바꾼다
       (배당 조정 전 일봉을 다시 샘플링하면 짧은 구간 수익률이 어긋나
        가격이 그대로인데도 ▲/▼ 신호가 흔들린다) */
    if (Array.isArray(base.spark) && base.spark.length >= 6) {
      const sp = base.spark.slice();
      sp[sp.length - 1] = round2(price);
      out.spark = sp;
    } else {
      out.spark = downsample(live.slice(-252), 60);
    }
    return out;
  }

  function patchTechnical(stk, row, atLabel) {
    const t = stk.technical || (stk.technical = {});
    if (!stk.techBase) {
      // 기준일 스냅샷 — 여러 번 눌러도 보정 기준이 흔들리지 않게 따로 둔다
      stk.techBase = {
        price: t.price, prevClose: t.prevClose, dayChangePct: t.dayChangePct,
        ma150: t.ma150, ma300: t.ma300, w150: t.w150, w300: t.w300,
        w150Dev: t.w150Dev, w300Dev: t.w300Dev,
        rsi14: t.rsi14, macdHist: t.macdHist, high52: t.high52, fromHigh52: t.fromHigh52,
        ret2d: t.ret2d, ret3d: t.ret3d, ret5d: t.ret5d,
        ret1m: t.ret1m, ret3m: t.ret3m, ret6m: t.ret6m, ret12m: t.ret12m,
        spark: Array.isArray(t.spark) ? t.spark.slice() : null,
      };
    }
    const resp = (row.response || [])[0] || {};
    const meta = resp.meta || {};
    const quote = ((resp.indicators || {}).quote || [{}])[0] || {};
    const ts = resp.timestamp || [];
    const closes = quote.close || [];
    const bars = [];
    for (let i = 0; i < closes.length; i++) {
      const c = closes[i];
      if (isNum(c) && c > 0) bars.push({ t: ts[i] || 0, c });
    }
    const calc = liveTechnicals(stk.techBase, bars, meta, (state.data && state.data.meta ? state.data.meta.as_of : '') || '');
    if (!calc) return false;
    Object.assign(t, calc);
    t.liveAt = atLabel;
    return true;
  }

  /* CNBC 시세만 반영 — Yahoo·프록시가 모두 막혔을 때 (현재가·오늘·52주 고점만, 이평선은 기준일 선 값을 쓴다) */
  function patchPriceOnly(stk, price) {
    const t = stk.technical || (stk.technical = {});
    const prev = isNum(t.prevClose) ? t.prevClose : null;
    if (prev && prev > 0) t.dayChangePct = round2((price / prev - 1) * 100);
    t.price = round2(price);
    if (isNum(t.ma150)) { t.ma150Dev = round2((price / t.ma150 - 1) * 100); t.above150 = price > t.ma150; }
    if (isNum(t.ma300)) { t.ma300Dev = round2((price / t.ma300 - 1) * 100); t.above300 = price > t.ma300; }
    if (isNum(t.w150)) { t.w150Dev = round2((price / t.w150 - 1) * 100); t.aboveW150 = price > t.w150; }
    if (isNum(t.w300)) { t.w300Dev = round2((price / t.w300 - 1) * 100); t.aboveW300 = price > t.w300; }
    if (isNum(t.high52)) {
      t.high52 = Math.max(t.high52, round2(price));
      t.fromHigh52 = round2((price / t.high52 - 1) * 100);
    }
    t.liveAt = nowHHMM();
    return true;
  }

  /* 지금 화면에 걸린 종목 — ⭐ 추천 + 📊 TOP + 🎯 타이밍 세 그룹(보이는 만큼) */
  function liveTargets() {
    const list = [];
    const add = (tk) => {
      const v = String(tk || '').toUpperCase();
      if (v && list.indexOf(v) === -1) list.push(v);
    };
    (state.recs ? state.recs.stocks : []).forEach((s) => add(s.ticker));
    (state.top || []).forEach((s) => add(s.ticker));
    if (state.timing) {
      (state.timing.groups.buy || []).slice(0, BUY_PREVIEW).forEach((s) => add(s.ticker));
      (state.timing.groups.warn || []).slice(0, WARN_PREVIEW).forEach((s) => add(s.ticker));
      (state.timing.groups.sell || []).slice(0, SELL_PREVIEW).forEach((s) => add(s.ticker));
    }
    return list.slice(0, 60);
  }

  async function getJSON(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store', mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch (_) { data = null; }
      if (data && typeof data.contents === 'string') {
        try { data = JSON.parse(data.contents); } catch (_) { /* 그대로 */ }
      }
      if (!data) throw new Error('JSON 아님');
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  /* Yahoo 다종목 일봉 — spark 는 한 번에 20종목까지. 프록시·호스트를 바꿔 가며 재시도 */
  async function sparkBatch(symbols) {
    const syms = symbols.join(',');
    for (let round = 0; round < 2; round++) {
      const host = round === 0 ? 'query1' : 'query2';
      const target = `https://${host}.finance.yahoo.com/v7/finance/spark?symbols=${syms}&range=2y&interval=1d&includePrePost=false&_=${Date.now()}${round}`;
      for (let i = 0; i < LIVE_PROXIES.length; i++) {
        const idx = (liveProxyIdx + i) % LIVE_PROXIES.length;
        try {
          const data = await getJSON(LIVE_PROXIES[idx](target), LIVE_TIMEOUT);
          const rows = (data && data.spark && data.spark.result) || [];
          if (rows.length) { liveProxyIdx = idx; return rows; }
        } catch (_) { /* 다음 프록시·호스트 */ }
      }
    }
    return [];
  }

  async function cnbcQuotes(tickers) {
    const url = `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${tickers.join('%7C')}` +
      '&requestMethod=itv&responseFormat=json&noform=1&partnerId=2&fund=0&exthrs=1&output=json';
    let count = 0;
    try {
      const data = await getJSON(url, 6000);
      const raw = ((data || {}).FormattedQuoteResult || {}).FormattedQuote;
      const rows = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      const bySym = {};
      rows.forEach((x) => { if (x && x.symbol) bySym[String(x.symbol).toUpperCase()] = x; });
      for (const stk of state.stocks) {
        const q = bySym[String(stk.ticker).toUpperCase()];
        if (!q) continue;
        const price = parseFloat(String(q.last == null ? '' : q.last).replace(/,/g, ''));
        if (!(price > 0)) continue;
        if (patchPriceOnly(stk, price)) count++;
      }
    } catch (_) { /* 무시 — 기준일 데이터 유지 */ }
    return count;
  }

  async function runLive() {
    if (state.liveLoading || state.loading) return;
    if (!state.data || !state.stocks.length) { toast('데이터를 먼저 불러와 주세요'); return; }
    const tickers = liveTargets();
    if (!tickers.length) { toast('실시간으로 볼 종목이 없어요'); return; }

    const btn = $('#liveBtn');
    const t0 = Date.now();
    state.liveLoading = true;
    if (btn) { btn.classList.add('spin'); btn.disabled = true; }
    state.liveBusy = `실시간 불러오는 중… 0/${tickers.length}`;
    renderMeta();
    try {
      const chunks = [];
      for (let i = 0; i < tickers.length; i += LIVE_BATCH) chunks.push(tickers.slice(i, i + LIVE_BATCH));
      let done = 0;
      const parts = await Promise.all(chunks.map(async (c) => {
        const rows = await sparkBatch(c);
        done += rows.length;
        state.liveBusy = `실시간 불러오는 중… ${Math.min(done, tickers.length)}/${tickers.length}`;
        renderMeta();
        return rows;
      }));
      const rows = parts.reduce((a, b) => a.concat(b), []);
      const atLabel = nowHHMM();
      let count = 0;
      let mode = 'full';
      if (rows.length) {
        const bySym = {};
        rows.forEach((r) => { if (r && r.symbol) bySym[String(r.symbol).toUpperCase()] = r; });
        for (const stk of state.stocks) {
          const row = bySym[String(stk.ticker).toUpperCase()];
          if (row && patchTechnical(stk, row, atLabel)) count++;
        }
      }
      if (!count) {           // Yahoo·프록시가 모두 막혔을 때는 현재가만이라도
        count = await cnbcQuotes(tickers);
        mode = 'price';
      }
      if (!count) {
        state.liveBusy = '';
        toast('실시간 시세를 못 받았어요 — 기준일 데이터 유지');
        return;
      }
      const sec = Math.max(0.1, Math.round((Date.now() - t0) / 100) / 10);
      state.live = { at: nowHHMM(), count, elapsed: sec, mode, total: tickers.length };
      compute(state.data);
      renderAllViews();
      toast(mode === 'price'
        ? `⚡ 현재가 ${count}종목 반영 · ${sec}초 (이평선·신호는 기준일 값)`
        : `⚡ 실시간 ${count}종목 반영 · ${sec}초 — 이평선·신호 다시 계산`);
    } catch (err) {
      console.error('[quant] live failed', err);
      toast('실시간 반영 실패 — 기준일 데이터 유지');
    } finally {
      state.liveLoading = false;
      state.liveBusy = '';
      if (btn) { btn.classList.remove('spin'); btn.disabled = false; }
      renderMeta();
    }
  }

  /* ───────────── 계산 + 전체 렌더 ───────────── */
  function compute(data) {
    state.data = data;
    state.stocks = data.stocks || [];
    const rows = state.stocks.filter(isLeadSetup).map((s) => [totalScore(s), s]);
    rows.sort((a, b) => (isNum(b[0]) ? b[0] : -1) - (isNum(a[0]) ? a[0] : -1));
    state.rows = rows;
    state.top = rows.slice(0, TOP_N).map(([sc, s], i) => cardOf(s, sc, i + 1));
    state.rest = rows.slice(TOP_N).map(([sc, s], i) => compactOf(s, sc, i + TOP_N + 1));
    const secs = {};
    rows.forEach(([, s]) => {
      const name = s.sectorKo || '기타';
      secs[name] = (secs[name] || 0) + 1;
    });
    const total = rows.length;
    state.sectors = Object.entries(secs)
      .map(([name, count]) => ({ name, count, share: total ? Math.round(count * 1000 / total) / 10 : 0 }))
      .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name));
    state.recs = buildRecs(rows, 6);
    state.timing = buildTiming(state.stocks, rows);
    state.note = buildNote();
  }

  function renderAllViews() {
    renderMeta();
    renderNote(state.note.latest);
    renderHistory(state.note.history, state.note.count);
    renderStats();
    renderTop();
    renderSectors();
    renderAll();
    renderRecs();
    renderTiming();
    renderTabBadges();
  }

  /* ───────────── 데이터 로드 ───────────── */
  async function loadData(force) {
    if (state.loading) return;
    state.loading = true;
    const btn = $('#refreshBtn');
    if (btn) btn.classList.add('spin');
    try {
      const url = `./data/quant_data.json${force ? `?t=${Date.now()}` : ''}`;
      const res = await fetch(url, { cache: force ? 'no-store' : 'default' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || !Array.isArray(data.stocks) || !data.stocks.length) throw new Error('데이터 형식 오류');
      state.live = null;        // 새 데이터로 갈아끼우면 실시간 반영 표시도 초기화
      compute(data);
      renderAllViews();
      if (force) toast('최신 데이터로 바뀌었어요');
    } catch (err) {
      console.error('[quant] load failed', err);
      let cached = null;
      try {
        const hit = await caches.match('./data/quant_data.json');
        if (hit) cached = await hit.json();
      } catch (_) { /* ignore */ }
      if (cached && cached.stocks) {
        compute(cached);
        renderAllViews();
        toast('오프라인 저장본을 보여 드려요');
        const p = $('#metaRow');
        if (p && !$('#metaRow .warnp')) p.insertAdjacentHTML('beforeend', '<span class="pill warnp">오프라인 저장본</span>');
      } else {
        const p = $('#metaRow');
        if (p) p.innerHTML = '<span class="pill warnp">데이터를 불러오지 못했어요 — 🔄 최신화를 눌러 주세요</span>';
        toast('데이터 로드 실패');
      }
    } finally {
      state.loading = false;
      if (btn) btn.classList.remove('spin');
    }
  }

  /* ───────────── 이벤트 바인딩 ───────────── */
  function bind() {
    $('#refreshBtn').addEventListener('click', () => loadData(true));
    $('#liveBtn').addEventListener('click', runLive);
    $('#csvBtn').addEventListener('click', downloadCSV);
    $('#search').addEventListener('input', applyFilter);
    $('#tsearch').addEventListener('input', applyTimingView);

    $$('#tabs .tab').forEach((el) => el.addEventListener('click', () => setView(el.getAttribute('data-view'))));

    /* 카드 펼침 (이벤트 위임) */
    document.addEventListener('click', (e) => {
      const card = e.target.closest && e.target.closest('.stock-card');
      if (card) { toggleCard(card); return; }
      const sellRow = e.target.closest && e.target.closest('#sellList .all-row');
      if (sellRow) { toggleSellRow(sellRow); return; }
      const allRow = e.target.closest && e.target.closest('#allList .all-row');
      if (allRow) { toggleAllRow(allRow); }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const t = e.target;
      if (!t.classList) return;
      if (t.classList.contains('stock-card') || t.classList.contains('all-row') || (t.classList.contains('stat') && t.classList.contains('clickable'))) {
        e.preventDefault();
        t.click();
      }
    });

    /* 브리핑 통계 박스 → 매매 타이밍 그룹 */
    $('#statGrid').addEventListener('click', (e) => {
      const box = e.target.closest('.stat.clickable');
      if (!box) return;
      const g = box.getAttribute('data-group');
      if (!g) return;
      setView('timing');
      setTimingGroup(g, true);
      jumpTo({ buy: '#secBuy', warn: '#secWarn', sell: '#secSell' }[g]);
    });

    /* 타이밍 통계 박스 · 그룹 버튼 */
    $('#timingStats').addEventListener('click', (e) => {
      const box = e.target.closest('.stat.clickable');
      if (!box) return;
      if (box.getAttribute('data-act') === 'brief') { setView('brief'); return; }
      const g = box.getAttribute('data-group');
      if (g) setTimingGroup(g);
    });
    $('#timingTabs').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-group]');
      if (b) setTimingGroup(b.getAttribute('data-group'));
    });

    $('#buyMore').addEventListener('click', () => { state.buyExpanded = !state.buyExpanded; applyTimingView(); });
    $('#warnMore').addEventListener('click', () => { state.warnExpanded = !state.warnExpanded; applyTimingView(); });
    $('#sellMore').addEventListener('click', () => { state.sellExpanded = !state.sellExpanded; applyTimingView(); });

    /* ↑ 맨 위로 */
    const fab = $('#fabTop');
    const onScroll = () => {
      const y = window.pageYOffset || document.documentElement.scrollTop || 0;
      if (fab) fab.classList.toggle('on', y > 420);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    if (fab) fab.addEventListener('click', () => {
      try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) { window.scrollTo(0, 0); }
    });
  }

  function boot() {
    let savedView = null, savedGroup = null;
    try { savedView = sessionStorage.getItem('qi_view'); } catch (_) { /* ignore */ }
    try { savedGroup = sessionStorage.getItem('qi_tgroup'); } catch (_) { /* ignore */ }
    if (savedGroup === 'buy' || savedGroup === 'warn' || savedGroup === 'sell') state.timingGroup = savedGroup;
    setView(savedView || 'brief', true);
    bind();
    loadData(false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
