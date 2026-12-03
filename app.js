/* ============================================================
   퀀트투자 · 멀티팩터 종목 발굴
   데이터: data/quant_data.json (Yahoo Finance 실제 데이터)
   ============================================================ */
(() => {
  'use strict';

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

  const FACTORS = ['quality', 'momentum', 'earnings'];
  const FACTOR_LABEL = { quality: '퀄리티', momentum: '모멘텀', earnings: '어닝' };
  const FACTOR_KO = { quality: '퀄리티·저평가', momentum: '모멘텀·이평선', earnings: '어닝 서프라이즈' };

  const WPRESETS = {
    default: { quality: 40, momentum: 35, earnings: 25 },
    balanced: { quality: 34, momentum: 33, earnings: 33 },
    quality: { quality: 60, momentum: 20, earnings: 20 },
    momentum: { quality: 20, momentum: 60, earnings: 20 },
    earnings: { quality: 20, momentum: 20, earnings: 60 },
    lead: { quality: 25, momentum: 35, earnings: 40 },
  };

  /* 한박자 선행 필터 — 실적이 먼저 터졌는데 주가는 아직 과열 전 초입
     (1) 어닝 서프라이즈 > 0%   (2) RSI 40~65 (과열 전)
     (3) 300일선 위 또는 150·300선 정배열, 300일선 이격 -12%~+20% (지지·초입)
     (4) 1년 수익률 100% 이상 이미 급등한 종목 제외  */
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

  const PRESETS = {
    lead: {
      desc: '한박자 선행 세팅 — 어닝 서프라이즈 40% 가중. 실적은 이미 예상을 웃돌았는데 주가는 아직 과열 전(RSI 40~65) · 300일선 위나 정배열 초입인 종목만. 1년 100% 이상 이미 급등한 종목은 제외합니다.',
      sort: 'total',
      weights: { quality: 25, momentum: 35, earnings: 40 },
      filter: isLeadSetup,
    },
    all: {
      desc: '전 팩터 백분위 종합 상위 종목. 가중치를 바꾸면 순위가 즉시 다시 매겨집니다.',
      sort: 'total',
      weights: { quality: 40, momentum: 35, earnings: 25 },
      filter: () => true,
    },
    magic: {
      desc: 'ROIC 12% 이상 · EV/EBITDA 18배 이하 · PER 25배 이하 — 조엘 그린블라트 마법공식형. 저평가·수익성 백분위로 정렬합니다.',
      sort: 'quality',
      filter: (s) =>
        (s.quality.roic ?? -99) >= 12 &&
        s.quality.evEbitda > 0 && s.quality.evEbitda <= 18 &&
        s.quality.peTrailing > 0 && s.quality.peTrailing <= 25,
    },
    ma: {
      desc: '현재가가 일봉 150일선·300일선 위 + 정배열(150>300), 300일선 이격 20% 이내 — 추세 초입의 돌파·지지 구간.',
      sort: 'momentum',
      filter: (s) => s.technical.above150 && s.technical.above300 && s.technical.goldenAlign &&
        (s.technical.ma300Dev ?? 99) <= 20,
    },
    surprise: {
      desc: '최근 분기 EPS 서프라이즈 +10% 이상. 서프라이즈 백분위가 높은 종목을 종합점수 순으로 봅니다.',
      sort: 'surprise',
      filter: (s) => (s.earnings?.epsSurprise ?? -99) >= 10,
    },
    cool: {
      desc: 'RSI 40~65 + 150일선 위 — 과매수 전, 상승 추세에 있는 종목을 종합점수순으로 봅니다.',
      sort: 'total',
      filter: (s) => {
        const r = s.technical.rsi14;
        return r != null && r >= 40 && r <= 65 && s.technical.above150;
      },
    },
  };

  const state = {
    data: null,
    stocks: [],
    weights: { ...WPRESETS.lead },
    preset: 'lead',
    sector: '',
    cap: '',
    search: '',
    sort: 'total',
    sortDir: 'desc',
    rows: [],
    loading: false,
  };

  /* ───────────── 포맷 helpers ───────────── */
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  const fmt = (v, d = 2) => (isNum(v) ? v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—');
  const fmtInt = (v) => (isNum(v) ? Math.round(v).toLocaleString('en-US') : '—');
  const fmtPct = (v, d = 1) => (isNum(v) ? `${v > 0 ? '+' : ''}${v.toFixed(d)}%` : '—');
  const fmtScore = (v) => (isNum(v) ? v.toFixed(1) : '—');
  const fmtCap = (v) => {
    if (!isNum(v) || v <= 0) return '—';
    if (v >= 1e12) return `$${(v / 1e12).toFixed(2)}T`;
    if (v >= 1e9) return `$${(v / 1e9).toFixed(v >= 1e11 ? 0 : 1)}B`;
    return `$${(v / 1e6).toFixed(0)}M`;
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const cls = (v) => (isNum(v) ? (v > 0 ? 'pos' : v < 0 ? 'neg' : '') : '');
  const topPct = (p) => (isNum(p) ? `상위 ${Math.max(1, Math.round(100 - p))}%` : '—');

  /* ───────────── 매도(익절) · 손절 신호 ─────────────
     사용자 합의 기준
       · 익절: RSI(14) ≥ 68 (70 이상이면 과열 경고) / 300일선 이격 ≥ +25%
       · 손절: 300일선 종가 이격 ≤ -3% (전제 이탈) / 매수 단가 대비 -8~-10% 마지노선(가이드)
     데이터에 20일선(ma20·above20) 필드는 없어 이격·이평선 조건은 300일선으로만 판정한다. */
  const EXIT_RULES = {
    rsiCut: 68,
    rsiHot: 70,
    devHot: 25,
    devCut: -3,
    stop1: -8,
    stop2: -10,
  };

  function exitSignals(s) {
    const t = s?.technical || {};
    const rsi = t.rsi14;
    const d300 = t.ma300Dev;
    const out = [];
    if (isNum(rsi) && rsi >= EXIT_RULES.rsiHot) {
      out.push({ tone: 'hot', text: `🔥 과열 RSI ${Math.floor(rsi)}`, tip: `RSI(14) ${rsi.toFixed(1)} — 70 이상 과열 구간. 1차 분할 익절, 추격 매수 금지` });
    } else if (isNum(rsi) && rsi >= EXIT_RULES.rsiCut) {
      out.push({ tone: 'warm', text: `📈 익절권 RSI ${Math.floor(rsi)}`, tip: `RSI(14) ${rsi.toFixed(1)} — 68 이상. 1차 분할 익절 검토 구간` });
    }
    if (isNum(d300) && d300 >= EXIT_RULES.devHot) {
      out.push({ tone: 'warm', text: `🔥 이격 과열 ${fmtPct(d300, 0)}`, tip: `300일선 이격 ${fmtPct(d300)} — +25% 이상 이격 과열. 신규 매수 자제, 보유분 일부 정리` });
    }
    if (isNum(d300) && d300 <= EXIT_RULES.devCut) {
      out.push({ tone: 'cut', text: `✂️ 300선 ${fmtPct(d300, 0)} 이탈`, tip: `300일선 종가 ${fmtPct(d300)} — -3% 이하 이탈. 추세 전제 붕괴, 손절 라인 확인` });
    }
    return out;
  }

  function sigLine(s, extraClass = '') {
    const sigs = exitSignals(s);
    if (!sigs.length) return '';
    return `<span class="sig-line ${extraClass}">${sigs.map((x) => `<span class="sig ${x.tone}" title="${esc(x.tip)}">${esc(x.text)}</span>`).join('')}</span>`;
  }

  function totalScore(s) {
    let sum = 0, wsum = 0;
    for (const f of FACTORS) {
      const v = s.scores?.[f];
      const w = state.weights[f] || 0;
      if (isNum(v) && w > 0) { sum += v * w; wsum += w; }
    }
    if (wsum === 0) return isNum(s.scores?.base) ? s.scores.base : null;
    return sum / wsum;
  }

  function avgPct(s, keys) {
    const vals = keys.map((k) => s.pcts?.[k]).filter(isNum);
    if (!vals.length) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  /* ───────────── 데이터 로드 ───────────── */
  async function loadData(force = false) {
    if (state.loading) return;
    state.loading = true;
    const btn = $('#refreshBtn');
    btn.classList.add('spin');
    try {
      const url = `./data/quant_data.json${force ? `?t=${Date.now()}` : ''}`;
      const res = await fetch(url, { cache: force ? 'no-store' : 'default' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.data = data;
      state.stocks = data.stocks || [];
      initMeta();
      buildSectorOptions();
      applyPreset('lead', false);
      state.sort = 'total';
      $('#sortSelect').value = 'total';
      render();
      if (force) toast('최신 데이터로 갱신했습니다');
    } catch (err) {
      console.error('[load]', err);
      // 오프라인 캐시 시도
      try {
        const cached = await caches.match('./data/quant_data.json');
        if (cached) {
          const data = await cached.json();
          state.data = data; state.stocks = data.stocks || [];
          initMeta(); buildSectorOptions(); applyPreset('lead', false); render();
          toast('오프라인 캐시 데이터를 표시합니다');
          return;
        }
      } catch (_) { /* ignore */ }
      $('#emptyState').hidden = false;
      $('#emptyState').innerHTML = '<div class="empty-icon">📡</div><p>데이터를 불러오지 못했습니다. 연결을 확인한 뒤 새로고침해 주세요.</p>';
      toast('데이터 로드 실패');
    } finally {
      state.loading = false;
      btn.classList.remove('spin');
    }
  }

  function initMeta() {
    const m = state.data.meta || {};
    $('#statCount').textContent = m.count ? m.count.toLocaleString('en-US') : state.stocks.length;
    $('#universeChip').textContent = `${(m.universe || state.stocks.length).toLocaleString('en-US')}개 후보`;
    $('#statAsOf').textContent = m.as_of || '—';
    $('#statGen').textContent = (m.generated_at || '—').replace(' KST', '');
    $('#asOfPill').innerHTML = `<span class="dot live"></span><span>기준일 <b>${esc(m.as_of || '—')}</b></span>`;
    $('#genPill').textContent = `갱신 ${(m.generated_at || '—').replace(' KST', '')}`;
    document.title = `퀀트투자 · 멀티팩터 종목 발굴 (${m.as_of || ''})`;
    const fa = document.getElementById('footAsOf');
    if (fa) fa.textContent = m.as_of || '—';

    const leaders = m.leaders || {};
    $$('.leader-card').forEach((card) => {
      const f = card.dataset.factor;
      const L = leaders[f];
      if (!L) return;
      $('[data-score]', card).textContent = fmtScore(L.score);
      $('[data-ticker]', card).textContent = L.ticker;
      $('[data-name]', card).textContent = L.name;
      $('[data-sector]', card).textContent = L.sector || '—';
      $('[data-price]', card).textContent = `$${fmt(L.price)}`;
      const s = state.stocks.find((x) => x.ticker === L.ticker);
      const box = $('[data-metrics]', card);
      if (s && box) {
        const q = s.quality || {}, t = s.technical || {}, e = s.earnings || {};
        const pairs = {
          quality: [['ROE', isNum(q.roe) ? q.roe.toFixed(1) + '%' : '—'], ['PER', fmt(q.peTrailing, 1)]],
          momentum: [['12개월', fmtPct(t.ret12m, 0)], ['150일선', fmtPct(t.ma150Dev, 0)]],
          earnings: [['EPS 서프라이즈', fmtPct(e.epsSurprise, 0)], ['매출 성장', fmtPct(e.revenueGrowth, 0)]],
        }[f] || [];
        box.innerHTML = pairs.map(([k, v]) => `<div><span class="lm-k">${k}</span><span class="lm-v">${v}</span></div>`).join('');
      }
      card.onclick = () => openStock(L.ticker);
    });
  }

  function buildSectorOptions() {
    const sel = $('#sectorSelect');
    const counts = new Map();
    state.stocks.forEach((s) => {
      const k = s.sectorKo || '기타';
      counts.set(k, (counts.get(k) || 0) + 1);
    });
    const items = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    sel.innerHTML = '<option value="">전체 섹터</option>' +
      items.map(([k, n]) => `<option value="${esc(k)}">${esc(k)} (${n})</option>`).join('');
  }

  /* ───────────── 필터/정렬 ───────────── */
  function matchesCap(s) {
    const mc = s.marketCap || 0;
    if (state.cap === '') return true;
    if (state.cap === '200') return mc >= 200e9;
    if (state.cap === '100') return mc >= 100e9 && mc < 200e9;
    if (state.cap === '20') return mc >= 20e9 && mc < 100e9;
    if (state.cap === '0') return mc < 20e9;
    return true;
  }

  function sortVal(s, key) {
    switch (key) {
      case 'total': return totalScore(s);
      case 'quality': case 'momentum': case 'earnings': return s.scores?.[key];
      case 'ret12m': return s.technical?.ret12m;
      case 'rsi': return s.technical?.rsi14;
      case 'pe': { const p = s.quality?.peTrailing; return p > 0 ? p : null; }
      case 'marketCap': return s.marketCap;
      case 'surprise': {
        const p = s.pcts?.['earnings.epsSurprise'];
        return isNum(p) ? p : s.earnings?.epsSurprise;
      }
      case 'price': return s.technical?.price;
      case 'roe': return s.quality?.roe;
      case 'ma150Dev': return s.technical?.ma150Dev;
      case 'ma300Dev': return s.technical?.ma300Dev;
      default: return totalScore(s);
    }
  }

  function computeRows() {
    const p = PRESETS[state.preset] || PRESETS.all;
    const q = state.search.trim().toLowerCase();
    let rows = state.stocks.filter((s) => {
      if (!p.filter(s)) return false;
      if (state.sector && (s.sectorKo || '기타') !== state.sector) return false;
      if (!matchesCap(s)) return false;
      if (q) {
        const hay = `${s.ticker} ${s.name} ${s.sectorKo || ''} ${s.industry || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const dir = state.sortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const va = sortVal(a, state.sort);
      const vb = sortVal(b, state.sort);
      const na = !isNum(va), nb = !isNum(vb);
      if (na && nb) return (totalScore(b) ?? 0) - (totalScore(a) ?? 0);
      if (na) return 1;  // null 은 항상 뒤로
      if (nb) return -1;
      if (va === vb) return (totalScore(b) ?? 0) - (totalScore(a) ?? 0);  // 동점은 종합점수 순
      return (va - vb) * dir;
    });
    state.rows = rows;
    return rows;
  }

  /* ───────────── 렌더 ───────────── */
  function scoreBar(v, kind, w = 44) {
    const val = isNum(v) ? Math.max(0, Math.min(100, v)) : 0;
    return `<span class="bar ${kind}"><i style="width:${val}%"></i></span>`;
  }

  function render() {
    const rows = computeRows();
    const total = rows.length;
    $('#countBadge').textContent = `${total}종목`;
    const p = PRESETS[state.preset];
    $('#presetDesc').textContent = p.desc;

    const top = rows[0];
    $('#topChip').textContent = top
      ? `👑 현재 1위 ${top.ticker} · ${totalScore(top).toFixed(1)}점`
      : '조건에 맞는 종목 없음';

    const tbody = $('#rankBody');
    const cards = $('#rankCards');
    const empty = $('#emptyState');
    empty.hidden = total > 0;
    $('#showingInfo').textContent = total
      ? `${total.toLocaleString('en-US')}종목 표시 중 · 정렬: ${$('#sortSelect').selectedOptions[0]?.textContent || ''}`
      : '';

    if (!total) { tbody.innerHTML = ''; cards.innerHTML = ''; return; }

    const isMobile = window.innerWidth <= 720;
    const tFrag = document.createDocumentFragment();
    const cFrag = document.createDocumentFragment();

    rows.forEach((s, i) => {
      const t = s.technical || {};
      const q = s.quality || {};
      const e = s.earnings || {};
      const ts = totalScore(s);
      const rank = i + 1;
      const rk = rank <= 3 ? `top${rank}` : '';
      const chg = t.dayChangePct;
      const names = esc(s.name || s.ticker);

      // ── 데스크톱 표 행
      if (!isMobile) {
      const tr = document.createElement('tr');
      tr.dataset.ticker = s.ticker;
      tr.tabIndex = 0;
      tr.innerHTML = `
        <td class="c-rank"><span class="rank-num ${rk}">${rank}</span></td>
        <td class="c-name">
          <div class="tk">
            <div class="tk-top"><span class="tk-sym">${esc(s.ticker)}</span><span class="tk-sec">${esc(s.sectorKo || '기타')}</span></div>
            <span class="tk-name">${names}</span>
            ${sigLine(s)}
          </div>
        </td>
        <td class="c-num"><span class="mini-bar"><span class="tscore">${fmtScore(ts)}</span>${scoreBar(ts, 't')}</span></td>
        <td class="c-score"><span class="mini-bar"><span class="score-cell">${fmtScore(s.scores?.quality)}</span>${scoreBar(s.scores?.quality, 'q')}</span></td>
        <td class="c-score"><span class="mini-bar"><span class="score-cell">${fmtScore(s.scores?.momentum)}</span>${scoreBar(s.scores?.momentum, 'm')}</span></td>
        <td class="c-score"><span class="mini-bar"><span class="score-cell">${fmtScore(s.scores?.earnings)}</span>${scoreBar(s.scores?.earnings, 'e')}</span></td>
        <td class="c-num"><span class="num">$${fmt(t.price)}</span><span class="chg ${cls(chg)}">${fmtPct(chg)}</span></td>
        <td class="c-num"><span class="num">${fmt(q.peTrailing, 1)}</span></td>
        <td class="c-num"><span class="num ${cls(q.roe)}">${isNum(q.roe) ? q.roe.toFixed(1) + '%' : '—'}</span></td>
        <td class="c-num"><span class="num">${isNum(t.rsi14) ? t.rsi14.toFixed(0) : '—'}</span></td>
        <td class="c-dev"><span class="dev ${isNum(t.ma150Dev) ? (t.ma150Dev >= 0 ? 'up' : 'down') : ''}">${fmtPct(t.ma150Dev)}</span></td>
        <td class="c-dev"><span class="dev ${isNum(t.ma300Dev) ? (t.ma300Dev >= 0 ? 'up' : 'down') : ''}">${fmtPct(t.ma300Dev)}</span></td>`;
      tFrag.appendChild(tr);
      }

      // ── 모바일 카드
      if (isMobile) {
      const card = document.createElement('article');
      card.className = 'stock-card';
      card.dataset.ticker = s.ticker;
      card.tabIndex = 0;
      card.innerHTML = `
        <div class="sc-top">
          <div class="sc-rank ${rk}">${rank}</div>
          <div class="sc-id">
            <div class="sc-sym">${esc(s.ticker)}<span class="tk-sec">${esc(s.sectorKo || '기타')}</span></div>
            <div class="sc-name">${names}</div>
          </div>
          <div class="sc-price"><b>$${fmt(t.price)}</b><span class="chg ${cls(chg)}">${fmtPct(chg)}</span></div>
        </div>
        <div class="sc-score">
          <span class="sc-total">${fmtScore(ts)}</span>
          <span class="sc-bar"><i style="width:${Math.max(0, Math.min(100, ts || 0))}%"></i></span>
        </div>
        <div class="sc-factors">
          <span class="sc-f q"><i></i>퀄리티 <b>${fmtScore(s.scores?.quality)}</b></span>
          <span class="sc-f m"><i></i>모멘텀 <b>${fmtScore(s.scores?.momentum)}</b></span>
          <span class="sc-f e"><i></i>어닝 <b>${fmtScore(s.scores?.earnings)}</b></span>
          <span class="sc-extra">RSI ${isNum(t.rsi14) ? t.rsi14.toFixed(0) : '—'} · 150일 ${fmtPct(t.ma150Dev, 0)}</span>
        </div>
        ${sigLine(s, 'sc-sig')}`;
      cFrag.appendChild(card);
      }
    });

    tbody.replaceChildren(tFrag);
    cards.replaceChildren(cFrag);

    // 이벤트 위임
    tbody.onclick = (ev) => {
      const tr = ev.target.closest('tr[data-ticker]');
      if (tr) openStock(tr.dataset.ticker);
    };
    tbody.onkeydown = (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        const tr = ev.target.closest('tr[data-ticker]');
        if (tr) { ev.preventDefault(); openStock(tr.dataset.ticker); }
      }
    };
    cards.onclick = (ev) => {
      const c = ev.target.closest('.stock-card');
      if (c) openStock(c.dataset.ticker);
    };
  }

  /* ───────────── 가중치 UI ───────────── */
  function syncWeightUI() {
    const sum = FACTORS.reduce((a, f) => a + (state.weights[f] || 0), 0);
    $$('.slider-row').forEach((row) => {
      const f = row.dataset.f;
      const input = $('input', row);
      const out = $('output', row);
      input.value = state.weights[f];
      input.style.setProperty('--pct', `${state.weights[f]}%`);
      out.textContent = sum > 0 ? `${Math.round((state.weights[f] / sum) * 100)}%` : '0%';
    });
    $$('[data-wpreset]').forEach((b) => {
      const key = b.dataset.wpreset;
      const p = WPRESETS[key];
      let on = p && FACTORS.every((f) => p[f] === state.weights[f]);
      // 선행형은 가중치+필터가 함께 걸린 상태일 때만 켜짐
      if (on && PRESETS[key]?.weights) on = state.preset === key;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function setWeights(w, label) {
    state.weights = { ...w };
    syncWeightUI();
    render();
    if (label) toast(label);
  }

  /* ───────────── CSV ───────────── */
  function exportCSV() {
    const rows = state.rows.length ? state.rows : computeRows();
    if (!rows.length) { toast('내보낼 종목이 없습니다'); return; }
    const head = [
      '순위', '티커', '종목명', '섹터', '현재가($)', '등락률(%)', '종합점수',
      '퀄리티', '모멘텀', '어닝', 'PER', 'Fwd PER', 'PBR', 'PSR', 'EV/EBITDA',
      'ROE(%)', 'ROA(%)', 'ROIC(%)', '영업이익률(%)', 'FCF수익률(%)',
      'RSI(14)', '스토캐스틱K', 'MACD', 'ADX(14)',
      '1개월(%)', '3개월(%)', '6개월(%)', '12개월(%)',
      '150일선 이격(%)', '300일선 이격(%)', '150주선 이격(%)',
      'EPS서프라이즈(%)', '매출성장(%)', '순익성장(%)', '목표가($)', '상승여력(%)', '시총($)',
    ];
    const cell = (v) => {
      if (v == null || (typeof v === 'number' && !isFinite(v))) return '';
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [head.join(',')];
    rows.forEach((s, i) => {
      const t = s.technical || {}, q = s.quality || {}, e = s.earnings || {};
      lines.push([
        i + 1, s.ticker, s.name, s.sectorKo, t.price, t.dayChangePct, isNum(totalScore(s)) ? totalScore(s).toFixed(1) : '',
        s.scores?.quality ?? '', s.scores?.momentum ?? '', s.scores?.earnings ?? '',
        q.peTrailing ?? '', q.peForward ?? '', q.pb ?? '', q.ps ?? '', q.evEbitda ?? '',
        q.roe ?? '', q.roa ?? '', q.roic ?? '', q.opMargin ?? '', q.fcfYield ?? '',
        t.rsi14 ?? '', t.stochK ?? '', t.macd ?? '', t.adx14 ?? '',
        t.ret1m ?? '', t.ret3m ?? '', t.ret6m ?? '', t.ret12m ?? '',
        t.ma150Dev ?? '', t.ma300Dev ?? '', t.w150Dev ?? '',
        e.epsSurprise ?? '', e.revenueGrowth ?? '', e.netIncomeGrowth ?? '',
        e.targetPrice ?? '', e.targetUpside ?? '', s.marketCap ?? '',
      ].map(cell).join(','));
    });
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    const asOf = state.data?.meta?.as_of || new Date().toISOString().slice(0, 10);
    const pname = { lead: '한박자선행', all: '멀티팩터', magic: '마법공식', ma: '150300선', surprise: '어닝서프라이즈', cool: '과열전' }[state.preset] || '멀티팩터';
    a.href = URL.createObjectURL(blob);
    a.download = `퀀트투자_${pname}_${asOf}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast(`${rows.length}종목 CSV를 저장했습니다`);
  }

  /* ───────────── 모달 ───────────── */
  let lastFocus = null;

  function openStock(ticker) {
    const s = state.stocks.find((x) => x.ticker === ticker);
    if (!s) return;
    lastFocus = document.activeElement;
    const body = $('#modalBody');
    body.innerHTML = buildDetail(s);
    $('#modal').hidden = false;
    document.body.style.overflow = 'hidden';
    $('#modal .modal-close').focus({ preventScroll: true });
    requestAnimationFrame(() => {
      drawRadar(s);
      drawSpark(s);
    });
    $('#modal .modal-panel').scrollTop = 0;
  }

  function closeModal() {
    $('#modal').hidden = true;
    document.body.style.overflow = '';
    if (lastFocus?.focus) lastFocus.focus({ preventScroll: true });
  }

  function buildDetail(s) {
    const t = s.technical || {}, q = s.quality || {}, e = s.earnings || {}, x = s.extra || {};
    const ts = totalScore(s);
    const chg = t.dayChangePct;
    const roicPct = topPct(s.pcts?.['quality.roic']);
    const pcts = s.pcts || {};

    const metric = (label, val, pctKey, suffix = '') => `
      <div class="metric">
        <span class="mk">${label}</span>
        <span class="mv">${val}${suffix}${isNum(pcts[pctKey]) ? `<span class="pct-badge">${topPct(pcts[pctKey])}</span>` : ''}</span>
      </div>`;

    const maRow = (label, maVal, dev, above) => `
      <div class="ma-row">
        <span class="l">${label}</span>
        <span class="r">
          <span>${isNum(maVal) ? '$' + fmt(maVal) : '—'}</span>
          <span class="${isNum(dev) ? (dev >= 0 ? 'pos' : 'neg') : ''}">${fmtPct(dev)}</span>
          ${above == null ? '' : `<span class="tag ${above ? 'up' : 'down'}">${above ? '위' : '아래'}</span>`}
        </span>
      </div>`;

    const gauge = (label, val, max, note, kind = '') => {
      if (!isNum(val)) return '';
      const w = Math.max(0, Math.min(100, (val / max) * 100));
      return `<div class="gauge">
        <div class="g-top"><span>${label}</span><b>${val.toFixed(1)}</b></div>
        <div class="g-track"><div class="g-fill ${kind}" style="width:${w}%"></div></div>
        ${note ? `<div class="note-line" style="margin-top:3px">${note}</div>` : ''}
      </div>`;
    };

    const rsi = t.rsi14;
    const rsiNote = !isNum(rsi) ? '' : rsi >= 70 ? '과열 구간 (70 이상)' : rsi <= 30 ? '과매도 구간 (30 이하)' : rsi >= 40 && rsi <= 65 ? '과열 전 건강한 구간 (40~65)' : '';

    // 매도(익절)·손절 체크
    const exSigs = exitSignals(s);
    const d300 = t.ma300Dev;
    const ruleRow = (label, value, hit, word) => `
      <div class="ma-row">
        <span class="l">${label}</span>
        <span class="r"><span>${value}</span><span class="tag ${hit ? 'down' : 'neutral'}">${hit ? word : '미해당'}</span></span>
      </div>`;
    const stop8 = isNum(t.price) ? t.price * (100 + EXIT_RULES.stop1) / 100 : null;
    const stop10 = isNum(t.price) ? t.price * (100 + EXIT_RULES.stop2) / 100 : null;

    return `
    <div class="m-head">
      <div class="m-title">
        <h2 id="mTicker">${esc(s.ticker)}</h2>
        <div class="m-sub">
          <span>${esc(s.name)}</span>
          <span class="tag neutral">${esc(s.sectorKo || '기타')}</span>
          ${s.industry ? `<span class="muted">${esc(s.industry)}</span>` : ''}
        </div>
      </div>
      <div class="m-price">
        <div class="p">$${fmt(t.price)}</div>
        <div class="d ${cls(chg)}">${fmtPct(chg)} <span class="muted" style="font-weight:500">전일</span></div>
      </div>
    </div>

    <div class="m-scores">
      <div class="mscore total"><div class="k">종합 (현재 가중치)</div><div class="v">${fmtScore(ts)}</div>${scoreBar(ts, 't')}</div>
      <div class="mscore"><div class="k"><i class="fdot q"></i>퀄리티·저평가</div><div class="v">${fmtScore(s.scores?.quality)}</div>${scoreBar(s.scores?.quality, 'q')}</div>
      <div class="mscore"><div class="k"><i class="fdot m"></i>모멘텀·이평선</div><div class="v">${fmtScore(s.scores?.momentum)}</div>${scoreBar(s.scores?.momentum, 'm')}</div>
      <div class="mscore"><div class="k"><i class="fdot e"></i>어닝 서프라이즈</div><div class="v">${fmtScore(s.scores?.earnings)}</div>${scoreBar(s.scores?.earnings, 'e')}</div>
    </div>

    <div class="m-grid">
      <div class="m-panel">
        <h3>팩터 프로필 <span class="hint">유니버스 백분위</span></h3>
        <canvas id="radarCanvas"></canvas>
      </div>
      <div class="m-panel">
        <h3>1년 가격 흐름 <span class="hint">일봉 종가</span></h3>
        <canvas id="sparkCanvas"></canvas>
        <div class="spark-meta"><span>52주 최고 $${fmt(t.high52)}</span><span>52주 최저 $${fmt(t.low52)}</span></div>
        <div class="spark-meta"><span>고점 대비 ${fmtPct(t.fromHigh52)}</span><span>시총 ${fmtCap(s.marketCap)}</span></div>
      </div>

      <div class="m-panel">
        <h3>밸류에이션 · 퀄리티 <span class="hint">낮을수록/높을수록 좋은 방향 반영</span></h3>
        <div class="metrics">
          ${metric('PER (TTM)', fmt(q.peTrailing, 1), 'quality.peTrailing')}
          ${metric('Forward PER', fmt(q.peForward, 1), 'quality.peForward')}
          ${metric('PBR', fmt(q.pb, 2), 'quality.pb')}
          ${metric('PSR', fmt(q.ps, 2), 'quality.ps')}
          ${metric('EV/EBITDA', fmt(q.evEbitda, 1), 'quality.evEbitda')}
          ${metric('FCF 수익률', isNum(q.fcfYield) ? q.fcfYield.toFixed(2) : '—', 'quality.fcfYield', '%')}
          ${metric('ROE', isNum(q.roe) ? q.roe.toFixed(1) : '—', 'quality.roe', '%')}
          ${metric('ROA', isNum(q.roa) ? q.roa.toFixed(1) : '—', 'quality.roa', '%')}
          ${metric('ROIC', isNum(q.roic) ? q.roic.toFixed(1) : '—', 'quality.roic', '%')}
          ${metric('영업이익률', isNum(q.opMargin) ? q.opMargin.toFixed(1) : '—', 'quality.opMargin', '%')}
        </div>
        <div class="note-line">백분위 배지는 유니버스 내 위치입니다. (예: 상위 12% = 상위 12% 이내)</div>
      </div>

      <div class="m-panel">
        <h3>150 · 300 이평선 <span class="hint">일·주봉</span></h3>
        <div class="ma-list">
          ${maRow('일봉 150일선', t.ma150, t.ma150Dev, t.above150)}
          ${maRow('일봉 300일선', t.ma300, t.ma300Dev, t.above300)}
          ${maRow('주봉 150주선', t.w150, t.w150Dev, t.aboveW150)}
        </div>
        <div class="metrics" style="margin-top:10px">
          ${metric('1개월', fmtPct(t.ret1m), 'technical.ret1m')}
          ${metric('3개월', fmtPct(t.ret3m), 'technical.ret3m')}
          ${metric('6개월', fmtPct(t.ret6m), 'technical.ret6m')}
          ${metric('12개월', fmtPct(t.ret12m), 'technical.ret12m')}
        </div>
        <div class="note-line">${t.goldenAlign ? '정배열 (150일선 &gt; 300일선)' : '역배열 또는 데이터 부족'} · 300일선 이격 ${fmtPct(t.ma300Dev)}</div>
      </div>

      <div class="m-panel">
        <h3>기술적 지표 <span class="hint">RSI · 스토캐스틱 · MACD · ADX</span></h3>
        <div class="gauges">
          ${gauge('RSI (14)', rsi, 100, rsiNote, rsi >= 70 ? 'warm' : 'cool')}
          ${gauge('스토캐스틱 %K (14,3,3)', t.stochK, 100, isNum(t.stochD) ? `%D ${t.stochD.toFixed(1)}` : '', t.stochK >= 80 ? 'warm' : 'cool')}
          ${gauge('ADX (14)', t.adx14, 100, isNum(t.adx14) ? (t.adx14 >= 25 ? '추세 강함 (25 이상)' : '추세 약함 (25 미만)') : '', '')}
        </div>
        <div class="metrics" style="margin-top:10px">
          ${metric('MACD', fmt(t.macd), '')}
          ${metric('Signal', fmt(t.macdSignal), '')}
          ${metric('MACD Hist', fmtPct(t.macdHist, 2), '')}
          ${metric('+DI / −DI', `${fmt(t.plusDi, 1)} / ${fmt(t.minusDi, 1)}`, '')}
        </div>
      </div>

      <div class="m-panel">
        <h3>실적 · 어닝 모멘텀 <span class="hint">최근 분기</span></h3>
        <div class="metrics">
          ${metric('EPS 서프라이즈', fmtPct(e.epsSurprise), 'earnings.epsSurprise')}
          ${metric('EPS 예상', fmt(e.epsEstimate, 2), '')}
          ${metric('EPS 실제', fmt(e.epsActual, 2), '')}
          ${metric('실적 발표일', e.reportDate || '—', '')}
          ${metric('매출 성장 (YoY)', fmtPct(e.revenueGrowth), 'earnings.revenueGrowth')}
          ${metric('순이익 성장', fmtPct(e.netIncomeGrowth), 'earnings.netIncomeGrowth')}
          ${metric('목표가', e.targetPrice ? `$${fmt(e.targetPrice)}` : '—', '')}
          ${metric('상승여력', fmtPct(e.targetUpside), 'earnings.targetUpside')}
        </div>
        <div class="note-line">${e.nextEarnings ? `다음 실적 발표: ${e.nextEarnings}` : '다음 실적 발표일 정보 없음'}${roicPct !== '—' ? ` · ROIC ${roicPct}` : ''}</div>
      </div>

      <div class="m-panel wide">
        <h3>매도(익절) · 손절 체크 <span class="hint">RSI 68+ · 300선 이격 +25% · 300선 -3%</span></h3>
        ${exSigs.length
          ? `<div class="sig-line">${exSigs.map((x) => `<span class="sig ${x.tone}" title="${esc(x.tip)}">${esc(x.text)}</span>`).join('')}</div>`
          : '<p class="note-line" style="margin-top:0">지금은 익절·손절 신호에 해당하지 않습니다.</p>'}
        <div class="ma-list" style="margin-top:10px">
          ${ruleRow('1차 분할 익절 · RSI(14) 68+', isNum(rsi) ? rsi.toFixed(1) : '—', isNum(rsi) && rsi >= EXIT_RULES.rsiCut, isNum(rsi) && rsi >= EXIT_RULES.rsiHot ? '과열' : '익절권')}
          ${ruleRow('이격 과열 · 300일선 +25%+', fmtPct(d300), isNum(d300) && d300 >= EXIT_RULES.devHot, '과열')}
          ${ruleRow('전제 이탈 손절 · 300일선 -3% 이하', fmtPct(d300), isNum(d300) && d300 <= EXIT_RULES.devCut, '이탈')}
        </div>
        <div class="note-line">기계적 손절 마지노선은 매수 단가 대비 <b>-8%(1차) ~ -10%(마지노선)</b>입니다.${isNum(t.price) ? ` 지금 $${fmt(t.price)}에 매수했다면 $${fmt(stop8)} / $${fmt(stop10)}가 해당합니다.` : ''} 150·300일선이 함께 깨지는 추세 이탈이라면 기계적 손절보다 먼저 비중을 줄입니다.</div>
      </div>

      <div class="m-panel wide">
        <h3>기타 <span class="hint">배당 · 변동성 · 거래량</span></h3>
        <div class="metrics" style="grid-template-columns:repeat(auto-fit,minmax(140px,1fr))">
          ${metric('배당수익률', isNum(x.dividendYield) ? x.dividendYield.toFixed(2) : '—', '', '%')}
          ${metric('베타', fmt(x.beta), '')}
          ${metric('평균 거래량', fmtInt(x.avgVolume), '')}
          ${metric('임직원', fmtInt(x.employees), '')}
          ${metric('시가총액', fmtCap(s.marketCap), '')}
          ${metric('상장 지수', s.index || '—', '')}
        </div>
      </div>
    </div>
    <p class="note-line">출처: Yahoo Finance · 기준일 ${esc(state.data?.meta?.as_of || '')} · 표시 값은 정보 제공용이며 투자 권유가 아닙니다.</p>`;
  }

  /* ───────────── 캔버스: 레이더 ───────────── */
  function setupCanvas(canvas, cssHeight) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || canvas.parentElement.clientWidth;
    const h = cssHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function drawRadar(s) {
    const canvas = $('#radarCanvas');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas, window.innerWidth <= 640 ? 244 : 268);
    const axes = [
      { k: '수익성', v: avgPct(s, ['quality.roe', 'quality.roa', 'quality.roic', 'quality.opMargin']) },
      { k: '밸류', v: avgPct(s, ['quality.peTrailing', 'quality.peForward', 'quality.evEbitda', 'quality.pb', 'quality.ps']) },
      { k: '모멘텀', v: avgPct(s, ['technical.ret1m', 'technical.ret3m', 'technical.ret6m', 'technical.ret12m']) },
      { k: '추세', v: avgPct(s, ['technical.ma150Dev', 'technical.ma300Dev', 'technical.w150Dev']) },
      { k: '어닝', v: avgPct(s, ['earnings.epsSurprise', 'earnings.revenueGrowth', 'earnings.netIncomeGrowth']) },
      { k: '목표가', v: avgPct(s, ['earnings.targetUpside']) },
    ];
    const n = axes.length;
    const cx = w / 2, cy = h / 2 + 2;
    const R = Math.max(52, Math.min(w / 2 - 58, h / 2 - 34));

    ctx.clearRect(0, 0, w, h);

    // 그리드
    for (let ring = 1; ring <= 4; ring++) {
      ctx.beginPath();
      for (let i = 0; i <= n; i++) {
        const a = (Math.PI * 2 * i) / n - Math.PI / 2;
        const r = (R * ring) / 4;
        const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.strokeStyle = ring === 4 ? 'rgba(148,163,184,.26)' : 'rgba(148,163,184,.11)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    // 축
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n - Math.PI / 2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
      ctx.strokeStyle = 'rgba(148,163,184,.12)';
      ctx.stroke();
    }

    // 데이터 폴리곤
    const pts = axes.map((ax, i) => {
      const a = (Math.PI * 2 * i) / n - Math.PI / 2;
      const v = Math.max(2, Math.min(100, isNum(ax.v) ? ax.v : 0));
      const r = (R * v) / 100;
      return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    });

    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    grad.addColorStop(0, 'rgba(34,211,238,.40)');
    grad.addColorStop(.65, 'rgba(59,130,246,.23)');
    grad.addColorStop(1, 'rgba(99,102,241,.09)');
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(125,211,252,.95)';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    pts.forEach(([x, y]) => {
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#e0f2fe';
      ctx.fill();
      ctx.strokeStyle = 'rgba(56,189,248,.9)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
    });

    // 라벨 + 값 (한 줄)
    const FONT_L = '600 10px -apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
    const FONT_V = '700 9.5px -apple-system, sans-serif';
    axes.forEach((ax, i) => {
      const a = (Math.PI * 2 * i) / n - Math.PI / 2;
      const lr = R + 15;
      const x = cx + Math.cos(a) * lr;
      const y = cy + Math.sin(a) * lr;
      const cosv = Math.cos(a);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const valTxt = isNum(ax.v) ? String(Math.round(ax.v)) : '—';
      ctx.font = FONT_L;
      const wl = ctx.measureText(ax.k).width;
      ctx.font = FONT_V;
      const wv = ctx.measureText(valTxt).width;
      const total = wl + 5 + wv;
      let sx = x;
      if (cosv < -0.25) sx = x - total;
      else if (Math.abs(cosv) <= 0.25) sx = x - total / 2;

      ctx.font = FONT_L;
      ctx.fillStyle = 'rgba(203,213,225,.92)';
      ctx.fillText(ax.k, sx, y);
      ctx.font = FONT_V;
      ctx.fillStyle = isNum(ax.v) ? 'rgba(125,211,252,.95)' : 'rgba(139,155,180,.5)';
      ctx.fillText(valTxt, sx + wl + 5, y);
    });
  }

  function drawSpark(s) {
    const canvas = $('#sparkCanvas');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas, 96);
    const data = (s.technical?.spark || []).filter(isNum);
    ctx.clearRect(0, 0, w, h);
    if (data.length < 2) {
      ctx.fillStyle = 'rgba(139,155,180,.6)';
      ctx.font = '11px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('가격 이력 없음', w / 2, h / 2);
      return;
    }
    const min = Math.min(...data), max = Math.max(...data);
    const pad = 6;
    const X = (i) => pad + (i / (data.length - 1)) * (w - pad * 2);
    const Y = (v) => h - pad - ((v - min) / (max - min || 1)) * (h - pad * 2);

    const up = data[data.length - 1] >= data[0];
    const line = up ? '#34d399' : '#fb7185';

    // 가로 기준선
    ctx.strokeStyle = 'rgba(148,163,184,.10)';
    ctx.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach((p) => {
      ctx.beginPath();
      ctx.moveTo(pad, pad + p * (h - pad * 2));
      ctx.lineTo(w - pad, pad + p * (h - pad * 2));
      ctx.stroke();
    });

    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, up ? 'rgba(52,211,153,.28)' : 'rgba(251,113,133,.26)');
    g.addColorStop(1, 'rgba(52,211,153,0)');
    ctx.beginPath();
    ctx.moveTo(X(0), Y(data[0]));
    data.forEach((v, i) => ctx.lineTo(X(i), Y(v)));
    ctx.lineTo(X(data.length - 1), h - pad);
    ctx.lineTo(X(0), h - pad);
    ctx.closePath();
    ctx.fillStyle = g;
    ctx.fill();

    ctx.beginPath();
    data.forEach((v, i) => (i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v))));
    ctx.strokeStyle = line;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(X(data.length - 1), Y(data[data.length - 1]), 3, 0, Math.PI * 2);
    ctx.fillStyle = line;
    ctx.fill();

    ctx.font = '9px -apple-system, sans-serif';
    ctx.fillStyle = 'rgba(139,155,180,.75)';
    ctx.textAlign = 'left';
    ctx.fillText(`$${max.toFixed(0)}`, pad, pad - 0.5 + 8);
    ctx.textAlign = 'right';
    ctx.fillText(`$${min.toFixed(0)}`, w - pad, h - 2);
  }

  /* ───────────── 이벤트 ───────────── */
  function bind() {
    $$('.slider-row input').forEach((input) => {
      input.addEventListener('input', () => {
        const f = input.closest('.slider-row').dataset.f;
        state.weights[f] = Number(input.value);
        syncWeightUI();
        scheduleRender();
      });
    });

    $$('[data-wpreset]').forEach((b) => {
      b.addEventListener('click', () => {
        const key = b.dataset.wpreset;
        // 선행형처럼 필터까지 묶인 프리셋은 가중치와 필터를 한 번에 적용
        if (PRESETS[key]?.weights) { applyPreset(key, true); return; }
        setWeights(WPRESETS[key]);
      });
    });

    $$('.preset').forEach((btn) => {
      btn.addEventListener('click', () => applyPreset(btn.dataset.preset, true));
    });

    $('#searchInput').addEventListener('input', (e) => {
      state.search = e.target.value;
      render();
    });
    $('#sectorSelect').addEventListener('change', (e) => { state.sector = e.target.value; render(); });
    $('#capSelect').addEventListener('change', (e) => { state.cap = e.target.value; render(); });
    $('#sortSelect').addEventListener('change', (e) => {
      state.sort = e.target.value;
      state.sortDir = 'desc';
      render();
    });
    $('#csvBtn').addEventListener('click', exportCSV);
    $('#refreshBtn').addEventListener('click', () => loadData(true));
    $('#resetFilters').addEventListener('click', resetFilters);

    $$('.rank-table th.sortable').forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (state.sort === key) state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
        else { state.sort = key; state.sortDir = 'desc'; }
        const sel = $('#sortSelect');
        if ([...sel.options].some((o) => o.value === key)) sel.value = key;
        render();
      });
    });

    $('#modal').addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#modal').hidden) closeModal();
    });

    // 화면 회전/리사이즈 시 모달 캔버스 재드로우
    let lastMobile = window.innerWidth <= 720;
    window.addEventListener('resize', () => {
      const nowMobile = window.innerWidth <= 720;
      if (nowMobile !== lastMobile) { lastMobile = nowMobile; scheduleRender(); }
    });

    let rt;
    window.addEventListener('resize', () => {
      if ($('#modal').hidden) return;
      clearTimeout(rt);
      rt = setTimeout(() => {
        const ticker = $('#mTicker')?.textContent;
        const s = state.stocks.find((x) => x.ticker === ticker);
        if (s) { drawRadar(s); drawSpark(s); }
      }, 160);
    });
  }

  let renderRaf = 0;
  function scheduleRender() {
    if (renderRaf) return;
    renderRaf = requestAnimationFrame(() => { renderRaf = 0; render(); });
  }

  function applyPreset(key, scroll = false) {
    if (!PRESETS[key]) return;
    state.preset = key;
    $$('.preset').forEach((b) => {
      const on = b.dataset.preset === key;
      b.classList.toggle('active', on);
      if (b.getAttribute('role') === 'tab') b.setAttribute('aria-selected', on ? 'true' : 'false');
      else b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const p = PRESETS[key];
    // 가중치까지 함께 지정하는 프리셋(한박자 선행)
    if (p.weights) state.weights = { ...p.weights };
    syncWeightUI();
    state.sort = p.sort;
    state.sortDir = 'desc';
    const sel = $('#sortSelect');
    if ([...sel.options].some((o) => o.value === p.sort)) sel.value = p.sort;
    render();
    if (scroll && key === 'lead') toast('🎯 한박자 선행 세팅 — 어닝 40% · RSI 40~65 · 300일선 초입');
    if (scroll && window.innerWidth <= 720) {
      $('.table-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function resetFilters() {
    state.search = '';
    state.sector = '';
    state.cap = '';
    $('#searchInput').value = '';
    $('#sectorSelect').value = '';
    $('#capSelect').value = '';
    applyPreset('lead');
  }

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  /* ───────────── 시작 ───────────── */
  function init() {
    bind();
    syncWeightUI();
    loadData(false);
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./service-worker.js').catch(() => {});
      });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
