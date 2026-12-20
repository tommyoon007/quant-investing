#!/usr/bin/env python3
"""🔗 퀀트투자 — 다른 공개 앱 JSON과의 교차 컨텍스트 수집.

읽어 오는 공개 출처 (실패해도 예외를 던지지 않고 None/빈 값으로 계속)
  - market-crash-alert : https://tommyoon007.github.io/market-crash-alert/data.json
      미국 증시 폭락 조기경보 위험지수(0~100)를 app.js 공식의 파이썬 포트(예언자 crash_radar.py 와 같은 식)로
      직접 계산한다. (data.json 자체에는 점수가 없고 지표 시계열·눈금만 들어 있다)
  - prophet            : https://prophet-383.pages.dev/data/sectors.json
      15개 섹터 기상(온도·이모지·라벨·티어)과 3개월/12개월 보정 기대수익률. crash_radar 가 있으면 위험지수
      교차 확인(같은 값인지)에 쓴다.
  - derivatives-radar  : https://derivatives-radar.pages.dev/data/predictions.json / history.json
      종목별 최신 스냅샷의 콜 벽·풋 벽·Max Pain·PCR·GEX·확률과 일별 이력 기준일.

사용: collect.py main() 에서 build_cross_context() 를 한 번 호출하고,
      attach_cross_context(payload, ctx) 로 meta.crossContext 와 각 stock.crossContext 를 채운다.
기존 4팩터 점수·한박자 선행 필터·가격 계산은 건드리지 않는다.
"""
from __future__ import annotations

import datetime as dt
import json
import math
import urllib.request

KST = dt.timezone(dt.timedelta(hours=9))
CRASH_DATA_URL = "https://tommyoon007.github.io/market-crash-alert/data.json"
CRASH_APP_URL = "https://tommyoon007.github.io/market-crash-alert/"
PROPHET_SECTORS_URL = "https://prophet-383.pages.dev/data/sectors.json"
DR_PREDICTIONS_URL = "https://derivatives-radar.pages.dev/data/predictions.json"
DR_HISTORY_URL = "https://derivatives-radar.pages.dev/data/history.json"
DR_APP_URL = "https://derivatives-radar.pages.dev/"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
REQ_TIMEOUT = 25

# ---------------------------------------------------------------------------
# market-crash-alert 위험지수 — app.js 공식의 파이썬 포트
# (토미툰007?/prophet scripts/crash_radar.py 2026-12-20 시점 코드 그대로)
# ---------------------------------------------------------------------------
CRASH_INDICATORS = [
    dict(id='BAMLH0A0HYM2', name='HY OAS', group='credit', weight=20, inverse=False, no_momentum=False,
         bands=[(8, None, 5, 'extreme', '극단 위험'), (6, None, 4, 'danger', '고위험'), (5, None, 3, 'warning', '경계'), (4, None, 2, 'caution', '주의'), (3, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='BAMLH0A3HYC', name='CCC OAS', group='credit', weight=12, inverse=False, no_momentum=False,
         bands=[(12, None, 5, 'extreme', '극단 위험'), (10, None, 4, 'danger', '고위험'), (8, None, 3, 'warning', '경계'), (6, None, 2, 'caution', '주의'), (5, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='HY_OAS_CHG20', name='HY OAS 20일 변화', group='credit', weight=22, inverse=False, no_momentum=True,
         bands=[(0.75, None, 5, 'extreme', '급격한 확대'), (0.4, None, 4, 'danger', '빠른 확대'), (0.2, None, 3, 'warning', '확대 경계'), (0.08, None, 2, 'caution', '주의'), (0, None, 1, 'safe', '보합'), (None, None, 0, 'verylow', '축소')]),
    dict(id='CCC_HY_GAP', name='CCC − HY 격차', group='credit', weight=18, inverse=False, no_momentum=False,
         bands=[(9, None, 5, 'extreme', '극단 위험'), (7.5, None, 4, 'danger', '고위험'), (6.5, None, 3, 'warning', '경계'), (5.5, None, 2, 'caution', '주의'), (4.75, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='BAMLC0A0CM', name='IG OAS', group='credit', weight=16, inverse=False, no_momentum=False,
         bands=[(3.5, None, 5, 'extreme', '극단 위험'), (2.4, None, 4, 'danger', '고위험'), (1.9, None, 3, 'warning', '경계'), (1.45, None, 2, 'caution', '주의'), (1.1, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='HYG_CHG20', name='HYG 20일 변화', group='credit', weight=12, inverse=True, no_momentum=True,
         bands=[(None, -8, 5, 'extreme', '급락'), (None, -5, 4, 'danger', '고위험'), (None, -3.5, 3, 'warning', '하락 경계'), (None, -2, 2, 'caution', '주의'), (None, -0.5, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='VIXCLS', name='VIX', group='market', weight=18, inverse=False, no_momentum=False,
         bands=[(40, None, 5, 'extreme', '극단 위험'), (30, None, 4, 'danger', '고위험'), (25, None, 3, 'warning', '경계'), (20, None, 2, 'caution', '주의'), (15, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='VIX_TERM', name='VIX 기간구조(3M/1M)', group='market', weight=18, inverse=True, no_momentum=False,
         bands=[(None, 0.85, 5, 'extreme', '깊은 역전'), (None, 0.93, 4, 'danger', '강한 역전'), (None, 1, 3, 'warning', '역전 임박'), (None, 1.06, 2, 'caution', '평탄'), (None, 1.18, 1, 'safe', '보통'), (None, None, 0, 'verylow', '가파른 콘탱고')]),
    dict(id='MOVE', name='MOVE', group='market', weight=15, inverse=False, no_momentum=False,
         bands=[(155, None, 5, 'extreme', '극단 위험'), (140, None, 4, 'danger', '고위험'), (130, None, 3, 'warning', '경계'), (120, None, 2, 'caution', '주의'), (100, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='SP500_200MA_GAP', name='S&P 500 200일선 이격', group='market', weight=11, inverse=True, no_momentum=False,
         bands=[(None, -20, 5, 'extreme', '깊은 이탈'), (None, -12, 4, 'danger', '고위험'), (None, -7, 3, 'warning', '추세 이탈'), (None, -3, 2, 'caution', '주의'), (None, 2, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='KRE_CHG20', name='지역은행 20일 변화', group='market', weight=11, inverse=True, no_momentum=True,
         bands=[(None, -25, 5, 'extreme', '급락'), (None, -15, 4, 'danger', '고위험'), (None, -9, 3, 'warning', '하락 경계'), (None, -4, 2, 'caution', '주의'), (None, 2, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='VVIX', name='VVIX', group='market', weight=27, inverse=False, no_momentum=False,
         bands=[(140, None, 5, 'extreme', '극단 위험'), (120, None, 4, 'danger', '고위험'), (105, None, 3, 'warning', '경계'), (90, None, 2, 'caution', '주의'), (75, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='NFCI', name='NFCI', group='financial', weight=20, inverse=False, no_momentum=False,
         bands=[(1, None, 5, 'extreme', '극단 위험'), (0.5, None, 4, 'danger', '고위험'), (0.25, None, 3, 'warning', '경계'), (0, None, 2, 'caution', '주의'), (-0.5, None, 1, 'safe', '완화적'), (None, None, 0, 'verylow', '매우 완화적')]),
    dict(id='SOFR_IORB_MA5', name='SOFR − IORB (5일 평균)', group='financial', weight=25, inverse=False, no_momentum=False,
         bands=[(20, None, 5, 'extreme', '극단 위험'), (10, None, 4, 'danger', '고위험'), (5, None, 3, 'warning', '경계'), (2, None, 2, 'caution', '주의'), (0, None, 1, 'safe', '보통'), (None, None, 0, 'verylow', '낮음')]),
    dict(id='NET_LIQ_CHG13', name='연준 순유동성 13주 변화', group='financial', weight=35, inverse=True, no_momentum=False,
         bands=[(None, -7, 5, 'extreme', '극단 축소'), (None, -5, 4, 'danger', '급격한 축소'), (None, -3, 3, 'warning', '축소 경계'), (None, -1.5, 2, 'caution', '주의'), (None, 0, 1, 'safe', '약한 축소'), (None, None, 0, 'verylow', '유동성 확대')]),
    dict(id='DFII10_CHG20', name='10Y 실질금리 20일 변화', group='financial', weight=20, inverse=False, no_momentum=True,
         bands=[(0.6, None, 5, 'extreme', '극단 급등'), (0.37, None, 4, 'danger', '가파른 급등'), (0.27, None, 3, 'warning', '경계'), (0.15, None, 2, 'caution', '주의'), (0, None, 1, 'safe', '보합'), (None, None, 0, 'verylow', '완화')]),
    dict(id='T10Y2Y', name='10Y - 2Y', group='recession', weight=30, inverse=True, no_momentum=False,
         bands=[(None, -1, 5, 'extreme', '깊은 역전'), (None, -0.5, 4, 'danger', '강한 역전'), (None, 0, 3, 'warning', '역전'), (None, 0.25, 2, 'caution', '역전 해소·평탄'), (None, 0.75, 1, 'safe', '완만한 정상화'), (None, None, 0, 'verylow', '양의 금리차')]),
    dict(id='T10Y3M', name='10Y - 3M', group='recession', weight=30, inverse=True, no_momentum=False,
         bands=[(None, -1, 5, 'extreme', '깊은 역전'), (None, -0.5, 4, 'danger', '강한 역전'), (None, 0, 3, 'warning', '역전'), (None, 0.25, 2, 'caution', '역전 해소·평탄'), (None, 1, 1, 'safe', '완만한 정상화'), (None, None, 0, 'verylow', '양의 금리차')]),
    dict(id='SAHMREALTIME', name='Sahm Rule', group='recession', weight=40, inverse=False, no_momentum=False,
         bands=[(0.5, None, 5, 'extreme', '공식 신호 기준 도달'), (0.4, None, 4, 'danger', '매우 근접'), (0.3, None, 3, 'warning', '상승 경계'), (0.2, None, 2, 'caution', '주의'), (0.1, None, 1, 'safe', '초기 상승'), (None, None, 0, 'verylow', '낮음')]),
]

CRASH_GROUPS = {
    "credit": {"label": "신용 위험", "weight": 38},
    "market": {"label": "시장 스트레스", "weight": 37},
    "financial": {"label": "금융여건", "weight": 15},
    "recession": {"label": "경기침체 신호", "weight": 10},
}

CRASH_MODEL = dict(level_weight=0.55, percentile_weight=0.45, percentile_low=0.60, percentile_high=0.95,
                   momentum_weight=0.18, momentum_cap=2.5,
                   momentum_steps=((5, 0.50), (20, 0.35)))

OVERALL_RISK_BANDS = [
    (0, 9, "극안정", "지표 전반이 역사적 저점, 과도한 안도감만 유의"),
    (10, 19, "매우 낮음", "신용·경기 모두 평온한 확장 구간"),
    (20, 29, "낮음", "일상적인 시장 변동 범위"),
    (30, 39, "관심", "일부 선행 지표가 평균 위로 고개를 드는 구간"),
    (40, 49, "주의", "단기 변동성·금리·은행주 약세 등 경계 신호 누적"),
    (50, 59, "경계", "스트레스가 뚜렷해 공격적 추격 매수 자제, 현금·방어 비중 점검"),
    (60, 69, "고위험", "본격적인 위험 회피·신용 경색 진행 (62점 이상 긴급 경보)"),
    (70, 79, "심각", "대형 조정·약세장 전환 위험이 큰 구간"),
    (80, 89, "위기", "유동성·신용 충격이 시장 전반으로 번지는 구간"),
    (90, 100, "극단 공황", "2008년·2020년 쇼크급 시스템 위기 구간"),
]

STATUS_TEXT = {"verylow": "매우 낮음", "safe": "낮음", "caution": "주의", "warning": "경계",
               "danger": "고위험", "extreme": "극단 위험", "unknown": "판단 보류"}


def _latest_obs(series):
    obs = (series or {}).get("observations") or []
    best = None
    for row in obs:
        if isinstance(row, list) and len(row) >= 2 and row[1] is not None:
            if best is None or str(row[0]) > str(best[0]):
                best = row
    return (best[0], float(best[1])) if best else (None, None)


def _clean_obs(series):
    obs = (series or {}).get("observations") or []
    out = []
    for row in obs:
        if isinstance(row, list) and len(row) >= 2 and row[1] is not None:
            try:
                out.append([str(row[0]), float(row[1])])
            except (TypeError, ValueError):
                continue
    out.sort(key=lambda x: x[0], reverse=True)
    return out


def _get_risk_band(value, ind):
    for band in ind["bands"]:
        lo, hi, _score, _status, _label = band
        if ind["inverse"]:
            if hi is None or value <= hi:
                return band
        else:
            if lo is None or value >= lo:
                return band
    return ind["bands"][-1]


def _percentile_of(quantiles, value):
    if not quantiles or len(quantiles) < 2:
        return None
    if value <= quantiles[0][1]:
        return 0.005
    if value >= quantiles[-1][1]:
        return 0.995
    for i in range(1, len(quantiles)):
        if value <= quantiles[i][1]:
            low_p, low_v = quantiles[i - 1]
            high_p, high_v = quantiles[i]
            span = high_v - low_v
            ratio = 0.5 if span == 0 else (value - low_v) / span
            return low_p + (high_p - low_p) * ratio
    return 0.995


def _risk_percentile(ind, value, obs_series):
    cal = (obs_series or {}).get("calibration") or {}
    raw = _percentile_of(cal.get("quantiles"), value)
    if raw is None:
        return None
    return 1 - raw if ind["inverse"] else raw


def _normalize_percentile(p):
    span = CRASH_MODEL["percentile_high"] - CRASH_MODEL["percentile_low"]
    if not span:
        return 0.0
    return max(0.0, min(1.0, (p - CRASH_MODEL["percentile_low"]) / span))


def _momentum_z(ind, series, offset=0):
    if ind["no_momentum"]:
        return 0.0
    obs = _clean_obs(series)
    cal = (series or {}).get("calibration") or {}
    if offset >= len(obs):
        return 0.0
    latest_value = obs[offset][1]
    direction = -1 if ind["inverse"] else 1
    changes = cal.get("change") or {}
    weighted = 0.0
    weight_used = 0.0
    for step, weight in CRASH_MODEL["momentum_steps"]:
        if offset + step >= len(obs):
            continue
        prev_value = obs[offset + step][1]
        stats = changes.get(str(step)) or {}
        deviation = stats.get("std")
        try:
            deviation = float(deviation)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(deviation) or deviation <= 0:
            continue
        weighted += weight * ((direction * (latest_value - prev_value)) / deviation)
        weight_used += weight
    if not weight_used:
        return 0.0
    z = weighted / weight_used
    cap = CRASH_MODEL["momentum_cap"]
    return max(-cap, min(cap, z))


def _indicator_contribution(ind, series, offset=0):
    obs = _clean_obs(series)
    if offset >= len(obs):
        return None
    value = obs[offset][1]
    band = _get_risk_band(value, ind)
    level = band[2] / 5.0
    pct = _risk_percentile(ind, value, series)
    relative = None if pct is None else _normalize_percentile(pct)
    if relative is not None:
        contribution = CRASH_MODEL["level_weight"] * level + CRASH_MODEL["percentile_weight"] * relative
    else:
        contribution = level
    return dict(indicator=ind, value=value, date=obs[offset][0], score=band[2], band=band,
                contribution=max(0.0, min(1.0, contribution)), momentum=_momentum_z(ind, series, offset))


def _apply_momentum(base, momentum):
    value = 100 * base * (1 + CRASH_MODEL["momentum_weight"] * momentum)
    return int(round(max(0.0, min(100.0, value))))


def _blend(items):
    weight_sum = sum(it["indicator"]["weight"] for it in items)
    if not weight_sum:
        return 0.0, 0.0, 0
    contribution = sum(it["indicator"]["weight"] * it["contribution"] for it in items) / weight_sum
    momentum = sum(it["indicator"]["weight"] * it["momentum"] for it in items) / weight_sum
    return contribution, momentum, _apply_momentum(contribution, momentum)


def build_risk_state(data, offset=0):
    items = []
    for ind in CRASH_INDICATORS:
        series = (data or {}).get(ind["id"])
        if not series:
            continue
        item = _indicator_contribution(ind, series, offset)
        if item:
            items.append(item)
    if not items:
        return dict(score=None, base=None, momentum=0.0, available_count=0, groups={}, details=[])
    groups = {}
    for key, config in CRASH_GROUPS.items():
        gi = [it for it in items if it["indicator"]["group"] == key]
        if not gi:
            groups[key] = dict(label=config["label"], weight=config["weight"], base=None, momentum=0.0, score=None)
            continue
        base, mom, score = _blend(gi)
        groups[key] = dict(label=config["label"], weight=config["weight"], base=base, momentum=mom, score=score)
    wsum = 0.0
    base_sum = 0.0
    mom_sum = 0.0
    for key, config in CRASH_GROUPS.items():
        g = groups[key]
        if g["score"] is None:
            continue
        wsum += config["weight"]
        base_sum += config["weight"] * g["base"]
        mom_sum += config["weight"] * g["momentum"]
    if not wsum:
        return dict(score=None, base=None, momentum=0.0, available_count=len(items), groups=groups, details=items)
    base = base_sum / wsum
    momentum = mom_sum / wsum
    return dict(score=_apply_momentum(base, momentum), base=base, momentum=momentum,
                available_count=len(items), groups=groups, details=items)


def overall_status(score):
    if score is None:
        return "unknown"
    if score >= 75:
        return "extreme"
    if score >= 62:
        return "danger"
    if score >= 48:
        return "warning"
    if score >= 34:
        return "caution"
    if score >= 20:
        return "safe"
    return "verylow"


def overall_band(score):
    if score is None:
        return None
    for lo, hi, label, meaning in OVERALL_RISK_BANDS:
        if lo <= score <= hi:
            return dict(label=label, meaning=meaning)
    return None


def _kst(iso_utc):
    if not iso_utc:
        return None
    try:
        d = dt.datetime.fromisoformat(str(iso_utc).replace("Z", "+00:00"))
        return d.astimezone(KST).strftime("%Y-%m-%d %H:%M KST")
    except Exception:  # noqa: BLE001
        return str(iso_utc)


def compute_crash_radar(payload):
    """data.json → 예언자가 쓰는 요약 dict."""
    data = (payload or {}).get("data") or {}
    state = build_risk_state(data)
    score = state.get("score")
    if score is None:
        return None

    def latest(ind_id):
        return _latest_obs(data.get(ind_id))[1]

    groups = {k: (g.get("score") if g.get("score") is not None else None) for k, g in state["groups"].items()}
    band = overall_band(score) or {}
    status = overall_status(score)
    latest_obs_dates = [d for d, _v in (_latest_obs(data.get(i["id"])) for i in CRASH_INDICATORS) if d]
    latest_observation = (payload or {}).get("latest_observation") or (max(latest_obs_dates) if latest_obs_dates else None)
    obs_age_days = None
    if latest_observation:
        try:
            obs_dt = dt.datetime.strptime(latest_observation, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc)
            obs_age_days = (dt.datetime.now(dt.timezone.utc) - obs_dt).days
        except Exception:  # noqa: BLE001
            obs_age_days = None

    def r(v, n=2):
        return None if v is None else round(float(v), n)

    return dict(
        source="tommyoon007/market-crash-alert",
        source_url=CRASH_APP_URL,
        data_url=CRASH_DATA_URL,
        score=score,
        status=status,
        status_text=STATUS_TEXT.get(status, "—"),
        band_label=band.get("label"),
        band_meaning=band.get("meaning"),
        groups=groups,
        momentum=r(state.get("momentum"), 2),
        vix=r(latest("VIXCLS")),
        vvix=r(latest("VVIX")),
        hy_oas=r(latest("BAMLH0A0HYM2")),
        hy_oas_chg20=r(latest("HY_OAS_CHG20")),
        hyg=r(latest("HYG")),
        hyg_chg20=r(latest("HYG_CHG20")),
        yield_spread_10y2y=r(latest("T10Y2Y")),
        yield_spread_10y3m=r(latest("T10Y3M")),
        sp500_200ma_gap=r(latest("SP500_200MA_GAP")),
        kre_chg20=r(latest("KRE_CHG20")),
        latest_observation=latest_observation,
        obs_age_days=obs_age_days,
        updated_at=(payload or {}).get("updated_at"),
        updated_at_kst=_kst((payload or {}).get("updated_at")),
        fetched_at=dt.datetime.now(KST).isoformat(timespec="seconds"),
        live=True,
        stale=bool(obs_age_days is not None and obs_age_days > 4),
    )



# ---------------------------------------------------------------------------
# 공개 JSON 가져오기
# ---------------------------------------------------------------------------
def fetch_json(url: str, timeout: int = REQ_TIMEOUT):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json",
                                                    "Accept-Encoding": "identity", "Cache-Control": "no-cache"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001
        print(f"  ! 교차 소스 조회 실패 {url} — {str(e)[:120]}", flush=True)
        return None


# ---------------------------------------------------------------------------
# 섹터 매핑 — yfinance sector/industry + 대표 티커 보강표 → 예언자 15개 섹터 id
# ---------------------------------------------------------------------------
YF_SECTOR_TO_PROPHET = {
    "Technology": "tech",
    "Healthcare": "healthcare",
    "Financial Services": "finance",
    "Consumer Cyclical": "cons-disc",
    "Consumer Defensive": "cons-stap",
    "Communication Services": "comm",
    "Industrials": "industrial",
    "Basic Materials": "materials",
    "Energy": "energy",
    "Utilities": "utilities",
    "Real Estate": "realestate",
}

TICKER_SECTOR = {}
for _t in ("AMD", "NVDA", "AVGO", "QCOM", "TXN", "MU", "AMAT", "LRCX", "KLAC", "ASML", "TSM", "ARM", "MRVL",
           "ON", "SWKS", "QRVO", "NXPI", "ADI", "MCHP", "TER", "ENTG", "ONTO", "CAMT", "ACLS", "ALAB", "CRDO",
           "SMCI", "WOLF", "INTC", "GFS", "SOXX", "SMH"):
    TICKER_SECTOR[_t] = "semi-ai"
for _t in ("COIN", "MSTR", "MARA", "RIOT", "CLSK", "HUT", "BITF", "GLXY", "BMNR", "XRPN", "IBIT"):
    TICKER_SECTOR[_t] = "crypto"
for _t in ("SPY", "DIA", "IWM", "QQQ", "TLT"):
    TICKER_SECTOR[_t] = "macro"


def sector_for_stock(ticker: str, sector: str | None, industry: str | None, prophet_tickers: dict) -> str | None:
    t = str(ticker or "").upper()
    if t in TICKER_SECTOR:
        return TICKER_SECTOR[t]
    if t in prophet_tickers:
        return prophet_tickers[t]
    ind = str(industry or "").lower()
    if "semiconductor" in ind or "solar" in ind:
        return "semi-ai"
    if sector in YF_SECTOR_TO_PROPHET:
        return YF_SECTOR_TO_PROPHET[sector]
    return None


# ---------------------------------------------------------------------------
# 수집 + 조립
# ---------------------------------------------------------------------------
def _latest_derivatives(pred_doc: dict | None, hist_doc: dict | None):
    """derivatives-radar predictions.json → 종목별 최신 스냅샷 + history.json 마지막 기준일 맵"""
    out: dict[str, dict] = {}
    hist_last: dict[str, str] = {}
    if isinstance(hist_doc, dict):
        for key, rows in (hist_doc.get("symbols") or {}).items():
            if isinstance(rows, list) and rows:
                dates = [r.get("date") for r in rows if isinstance(r, dict) and r.get("date")]
                if dates:
                    hist_last[key] = max(dates)
    preds = (pred_doc or {}).get("predictions") if isinstance(pred_doc, dict) else pred_doc
    if not isinstance(preds, list):
        return out, hist_last, None
    for rec in preds:
        if not isinstance(rec, dict):
            continue
        market, sym = rec.get("market"), str(rec.get("symbol") or "").upper()
        if not market or not sym:
            continue
        key = f"{market}:{sym}"
        sort_key = (str(rec.get("asOf") or ""), str(rec.get("snapshotAt") or ""))
        prev = out.get(key)
        if prev is None or sort_key >= prev["_sort"]:
            gex = rec.get("gex") if isinstance(rec.get("gex"), dict) else None
            out[key] = {
                "_sort": sort_key,
                "asOf": rec.get("asOf"),
                "spot": rec.get("spot"),
                "callWall": rec.get("callWall"),
                "putWall": rec.get("putWall"),
                "maxPain": rec.get("maxPain"),
                "pcr": rec.get("pcr"),
                "gexRegime": gex.get("regime") if gex else None,
                "gexNetM": gex.get("netM") if gex else None,
                "gexRatio": gex.get("ratio") if gex else None,
                "gexFlip": gex.get("flip") if gex else None,
                "upper": rec.get("upper"),
                "lower": rec.get("lower"),
                "bull": rec.get("bull"),
                "box": rec.get("box"),
                "bear": rec.get("bear"),
                "horizonDays": rec.get("horizonDays"),
                "vix": rec.get("vix"),
                "historyLastDate": hist_last.get(key),
            }
    for v in out.values():
        v.pop("_sort", None)
    updated = (pred_doc or {}).get("updatedAt") if isinstance(pred_doc, dict) else None
    return out, hist_last, updated


def build_cross_context() -> dict:
    """다른 앱 공개 JSON 4개를 읽어 교차 컨텍스트 묶음을 만든다 (실패 항목은 None)."""
    ctx = {"fetched_at": dt.datetime.now(KST).isoformat(timespec="seconds"), "crash": None,
           "crash_prophet": None, "sectors": {}, "prophet_tickers": {}, "derivatives": {},
           "deriv_updated_at": None, "errors": []}

    crash_payload = fetch_json(CRASH_DATA_URL)
    if crash_payload is not None:
        try:
            ctx["crash"] = compute_crash_radar(crash_payload)
        except Exception as e:  # noqa: BLE001
            ctx["errors"].append(f"crash calc: {str(e)[:120]}")
    else:
        ctx["errors"].append("market-crash-alert data.json 조회 실패")

    prop = fetch_json(PROPHET_SECTORS_URL)
    if isinstance(prop, dict):
        for sec in prop.get("sectors") or []:
            if not isinstance(sec, dict) or not sec.get("id"):
                continue
            w = sec.get("weather") or {}
            cal = (sec.get("future") or {}).get("calibrated") or {}
            ctx["sectors"][sec["id"]] = {
                "name": sec.get("name") or sec["id"],
                "icon": sec.get("icon") or "",
                "score": w.get("score"),
                "tier": w.get("tier"),
                "emoji": w.get("emoji") or "",
                "label": w.get("label") or "",
                "expected3mPct": cal.get("expected_3m_pct"),
                "expected12mPct": cal.get("expected_12m_pct"),
                "direction": cal.get("direction"),
            }
            for t in sec.get("tickers") or []:
                k = str(t).upper()
                ctx["prophet_tickers"].setdefault(k, sec["id"])
                ctx["prophet_tickers"].setdefault(k.replace(".KS", "").replace(".KQ", ""), sec["id"])
        cr = prop.get("crash_radar") or {}
        if cr.get("score") is not None:
            ctx["crash_prophet"] = {
                "score": cr.get("score"), "bandLabel": cr.get("band_label"),
                "status": cr.get("status"), "statusText": cr.get("status_text"),
                "updatedAtKst": cr.get("updated_at_kst"), "latestObservation": cr.get("latest_observation"),
                "prophetUpdatedAt": (prop.get("meta") or {}).get("updated_at_kst"),
            }
        if ctx["crash"] and ctx["crash_prophet"]:
            ctx["crash_prophet"]["matchesDirect"] = (int(ctx["crash"]["score"]) == int(ctx["crash_prophet"]["score"]))
    else:
        ctx["errors"].append("prophet sectors.json 조회 실패")
    if ctx["crash"] is None and ctx["crash_prophet"] is not None:
        # 직접 계산이 실패하면 예언자가 계산한 같은 위험지수로 폴백(교차 확인)
        ctx["crash"] = {"score": ctx["crash_prophet"]["score"], "status": ctx["crash_prophet"].get("status"),
                        "status_text": ctx["crash_prophet"].get("statusText"),
                        "band_label": ctx["crash_prophet"].get("bandLabel"),
                        "fallbackFrom": "prophet crash_radar"}

    pred_doc = fetch_json(DR_PREDICTIONS_URL)
    hist_doc = fetch_json(DR_HISTORY_URL)
    deriv, _hist_last, d_upd = _latest_derivatives(pred_doc, hist_doc)
    ctx["derivatives"] = deriv
    ctx["deriv_updated_at"] = d_upd
    if pred_doc is None:
        ctx["errors"].append("derivatives-radar predictions.json 조회 실패")
    return ctx


def cross_meta(ctx: dict) -> dict:
    """quant_data.json meta.crossContext — 상단 배지·요약용"""
    crash = ctx.get("crash") or None
    crash_out = None
    if crash:
        crash_out = {k: crash.get(k) for k in (
            "score", "status", "status_text", "band_label", "band_meaning", "groups", "momentum",
            "vix", "vvix", "hy_oas", "hy_oas_chg20", "hyg", "hyg_chg20", "yield_spread_10y2y",
            "yield_spread_10y3m", "sp500_200ma_gap", "kre_chg20", "latest_observation", "obs_age_days",
            "updated_at", "updated_at_kst", "stale", "fallbackFrom")}
        crash_out["source"] = "market-crash-alert (동일 공식 파이썬 계산)" if not crash.get("fallbackFrom") else "prophet crash_radar 폴백"
    return {
        "updated_at": dt.datetime.now(KST).isoformat(timespec="seconds"),
        "crash": crash_out,
        "crashProphetCheck": ctx.get("crash_prophet"),
        "sectors": ctx.get("sectors") or {},
        "derivatives": {
            "source": DR_PREDICTIONS_URL, "app": DR_APP_URL,
            "updatedAt": ctx.get("deriv_updated_at"),
            "symbols": len(ctx.get("derivatives") or {}),
        },
        "sources": [CRASH_DATA_URL, PROPHET_SECTORS_URL, DR_PREDICTIONS_URL, DR_HISTORY_URL],
        "errors": ctx.get("errors") or [],
        "notes": "교차 컨텍스트 — market-crash-alert 위험지수, 예언자 15개 섹터 기상·기대수익률, 파생 레이더 최신 옵션 벽·GEX·Max Pain·PCR. 기존 4팩터 점수 공식과는 별개이며 참고용입니다.",
    }


def stock_cross(stock: dict, ctx: dict) -> dict | None:
    """종목 하나의 crossContext — 섹터 기상 배지 + (있으면) 파생 옵션 벽·GEX 요약"""
    sectors = ctx.get("sectors") or {}
    sid = sector_for_stock(stock.get("ticker"), stock.get("sector"), stock.get("industry"), ctx.get("prophet_tickers") or {})
    sec_out = None
    if sid and sid in sectors:
        s = sectors[sid]
        sec_out = {"id": sid, "name": s.get("name"), "icon": s.get("icon"), "score": s.get("score"),
                   "tier": s.get("tier"), "emoji": s.get("emoji"), "label": s.get("label"),
                   "expected3mPct": s.get("expected3mPct"), "expected12mPct": s.get("expected12mPct"),
                   "direction": s.get("direction")}
    dkey = f"us:{str(stock.get('ticker') or '').upper()}"
    dv = (ctx.get("derivatives") or {}).get(dkey)
    if not sec_out and not dv:
        return None
    out = {}
    if sec_out:
        out["sector"] = sec_out
    if dv:
        out["deriv"] = dv
    return out


def attach_cross_context(payload: dict, ctx: dict) -> int:
    """quant_data.json payload 에 meta.crossContext 와 stock.crossContext 를 채운다. 반환: crossContext 가 붙은 종목 수"""
    payload["meta"]["crossContext"] = cross_meta(ctx)
    n = 0
    for st in payload.get("stocks") or []:
        cc = stock_cross(st, ctx)
        if cc:
            st["crossContext"] = cc
            n += 1
        else:
            st.pop("crossContext", None)
    return n
