#!/usr/bin/env python3
"""
퀀트투자 · 멀티팩터 종목 발굴 — 데이터 수집/계산 파이프라인
------------------------------------------------------------
무료 소스(Yahoo Finance via yfinance, Wikipedia 티커 목록)만 사용해
미국 대형·중대형주 유니버스(S&P 500 + Nasdaq-100 + 반도체/AI/비트코인 관련주)의
실제 최신 데이터를 수집하고, 팩터별 백분위 점수를 계산해 data/quant_data.json 을 만든다.

추가(선택) — MARKETDATA_API_KEY 가 있으면 MarketData.app 으로 최종 상위 추천 종목 +
보유 종목의 ATM 예상 변동폭(±%)을 붙인다. 종목당 만기 목록 조회 1크레딧 + 선택 만기 체인 조회
1크레딧 = 2크레딧, 하루 OPTION_TARGET_MAX(25)종목 · OPTION_BUDGET(50)크레딧 이내로 제한한다.
만기는 0DTE 를 제외한 14~35질 사이의 가장 가까운 만기 1개를 골라 그 만기만 조회한다.
키가 없거나 실패하면 그 종목의 options 는 null 로 두고 수집은 그대로 진행한다.
MarketData.app 의 date 쿼리는 과거 세션 전용이라 as_of 가 미국 동부 오늘(아직 과거 세션이 아닌
날짜)이면 date=as_of 가 400 Invalid date 가 된다 → 미국 동부 오늘의 직전 평일을 과거 세션 후보로
쓰고, 휴장일(404 no_data)·미확정 세션(402 latest available)·400 은 하루씩 되돌리며 실제 거래일을
찾는다. (date 생략은 마지막 폴백 — 유료 플랜에서는 실시간 체인이 계약 수만큼 크레딧을 쓴다.)
단, 직전 data/quant_data.json 에 저장된 options 가 기준일(as_of)로부터 OPTION_CARRY_DAYS(7)일
미만이면 키 없음·조회 실패와 무관하게 그대로 유지(보존)한다. 7일 이상 오래됐을 때만 비운다.
실적 발표 임박(D-N)은 yfinance earnings_dates/calendar 의 다음 실적일로 계산한다.

원칙
- 실제로 수집된 값만 저장한다. 수집 실패 종목/항목은 건너뛰거나 null 로 둔다. (더미/추정치 금지)
- 지표는 일봉/주봉 종가에서 직접 계산한다. (RSI, 스토캐스틱, MACD, ADX, 이평선 이격)
- MARKETDATA_API_KEY 는 환경변수로만 읽고 출력·저장하지 않는다.

사용:  python3 scripts/collect.py [--limit N] [--no-cache]
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import requests
import yfinance as yf

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cross_context import attach_cross_context, build_cross_context  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
CACHE_DIR = ROOT / "scripts" / ".cache"
OUT_PATH = DATA_DIR / "quant_data.json"

KST = timezone(timedelta(hours=9))
UA = {"User-Agent": "Mozilla/5.0 (compatible; quant-investing-collector/1.0)"}

# ---- MarketData.app 옵션 예상 변동폭 · 실적 임박 ----
MD_API = "https://api.marketdata.app/v1"
MD_KEY_ENV = "MARKETDATA_API_KEY"          # 환경변수로만 읽는다 (출력·파일 저장 금지)
ET_TZ = ZoneInfo("America/New_York")       # MarketData.app 의 date 파라미터 기준 시간대 (미국 동부)


def _et_today() -> str:
    """미국 동부 오늘 날짜(YYYY-MM-DD). MarketData.app 의 date 는 '과거' 세션 전용이라 오늘은 넘기면 안 된다."""
    return datetime.now(ET_TZ).strftime("%Y-%m-%d")


def _prev_weekday(date_str: str) -> str | None:
    """date_str 의 직전 평일(월~금) 날짜 — 휴장일은 API 404 no_data·402 응답으로 추가 보정한다."""
    try:
        d = datetime.strptime(str(date_str)[:10], "%Y-%m-%d").date() - timedelta(days=1)
    except Exception:
        return None
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d.strftime("%Y-%m-%d")


OPTION_TARGET_MAX = 25                      # 옵션 조회 종목 상한 — 종목당 2크레딧(만기 목록 1 + 체인 1) = 하루 최대 50크레딧
OPTION_BUDGET = 50                          # 하루 최대 크레딧 — 무료 플랜(하루 100)의 절반 이내
OPTION_MIN_DTE = 14                         # 만기 선택 범위 — 0DTE·단기 만기 제외(변동폭이 너무 작아 정보 가치가 낮음)
OPTION_MAX_DTE = 35                         # 14~35질 사이의 가장 가까운 만기 1개만 체인 조회
OPTION_STRIKE_LIMIT = 15                    # ATM 주변 행사가만 수신 → 계약 1,000개 미만로 1크레딧 보장(역사적 체인 1크레딧/1,000계약)
OPTION_CARRY_DAYS = 7                       # 키 없음·조회 실패 시 직전 options 보존 기간 — 기준일(as_of)로부터 이 일수 미만이면 유지, 이상이면 비움
OPTION_CACHE_HOURS = 20                     # 같은 기준일 재실행 시 크레딧 재소모 방지
HOLDINGS_URL = "https://tommyoon007.github.io/portfolio-manager/sec_tickers.json"  # 공개 보유 티커 목록(수량·평단 없음)
EARNINGS_SOON_DAYS = 14                     # 실적 임박 기준 (D-14 이내)
APP_WEIGHTS = {"quality": 25, "momentum": 35, "earnings": 40}   # app.js WEIGHTS 와 같은 기본 종합점수 가중치

# 반도체 · AI · 비트코인/크립토 관련주 (위키 목록에 없는 종목 보강)
EXTRA_TICKERS = [
    # 반도체 / 반도체 장비
    "AMD", "NVDA", "AVGO", "QCOM", "TXN", "MU", "AMAT", "LRCX", "KLAC", "ASML",
    "TSM", "ARM", "MRVL", "ON", "SWKS", "QRVO", "NXPI", "ADI", "MCHP", "TER",
    "ENTG", "ONTO", "CAMT", "ACLS", "ALAB", "CRDO", "SMCI", "WOLF", "INTC", "GFS",
    # AI / 소프트웨어 / 데이터
    "PLTR", "AI", "SNOW", "DDOG", "NET", "ZS", "MDB", "OKTA", "PATH", "IONQ",
    "RGTI", "QBTS", "SOUN", "BBAI", "APP", "TTD", "CRWD", "PANW", "NOW", "CRM",
    # 비트코인 / 크립토 / 디지털자산
    "COIN", "MSTR", "MARA", "RIOT", "CLSK", "HUT", "BITF", "HOOD", "SOFI", "GLXY",
    # 전력/데이터센터 인프라 (AI 수혜)
    "VST", "CEG", "TLN", "NRG", "GEV", "ETN", "PWR",
]

# 업종 보정: yfinance sector 문자열이 비어 있을 때 위키 GICS 로 채운다.
SECTOR_MAP = {
    "Information Technology": "Technology",
    "Health Care": "Healthcare",
    "Financials": "Financial Services",
    "Consumer Discretionary": "Consumer Cyclical",
    "Consumer Staples": "Consumer Defensive",
    "Communication Services": "Communication Services",
    "Industrials": "Industrials",
    "Materials": "Basic Materials",
    "Energy": "Energy",
    "Utilities": "Utilities",
    "Real Estate": "Real Estate",
}
SECTOR_KO = {
    "Technology": "정보기술",
    "Healthcare": "헬스케어",
    "Financial Services": "금융",
    "Consumer Cyclical": "경기소비재",
    "Consumer Defensive": "필수소비재",
    "Communication Services": "커뮤니케이션",
    "Industrials": "산업재",
    "Basic Materials": "소재",
    "Energy": "에너지",
    "Utilities": "유틸리티",
    "Real Estate": "부동산",
}


# ----------------------------------------------------------------------------- 유니버스
def fetch_universe() -> dict[str, dict]:
    """S&P 500 + Nasdaq-100 위키 표 + 보강 목록 → {ticker: {name, sector}}"""
    uni: dict[str, dict] = {}

    try:
        r = requests.get("https://en.wikipedia.org/wiki/List_of_S%26P_500_companies",
                         headers=UA, timeout=40)
        r.raise_for_status()
        t = pd.read_html(io.StringIO(r.text))[0]
        for _, row in t.iterrows():
            sym = str(row["Symbol"]).strip().replace(".", "-")
            uni[sym] = {
                "name": str(row.get("Security", sym)).strip(),
                "sector": SECTOR_MAP.get(str(row.get("GICS Sector", "")).strip(), None),
                "index": "S&P 500",
            }
        print(f"[universe] S&P 500: {len(uni)} 종목", flush=True)
    except Exception as e:
        print(f"[universe] S&P 500 목록 실패: {e}", flush=True)

    try:
        r = requests.get("https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies",
                         headers=UA, timeout=40)
        if r.status_code != 200:
            r = requests.get("https://en.wikipedia.org/wiki/Nasdaq-100", headers=UA, timeout=40)
        r.raise_for_status()
        tables = pd.read_html(io.StringIO(r.text))
        tbl = None
        for t in tables:
            cols = [str(c).lower() for c in t.columns]
            if any("ticker" in c for c in cols) and len(t) > 50:
                tbl = t
                break
        n = 0
        if tbl is not None:
            tick_col = [c for c in tbl.columns if "ticker" in str(c).lower()][0]
            name_col = [c for c in tbl.columns if "company" in str(c).lower()] or [tbl.columns[0]]
            sec_col = [c for c in tbl.columns if "sector" in str(c).lower() or "gics" in str(c).lower()
                       or "icb industry" in str(c).lower()]
            for _, row in tbl.iterrows():
                sym = str(row[tick_col]).strip().replace(".", "-")
                if not sym or sym.upper() == "NAN" or not sym.replace("-", "").isalnum():
                    continue
                if sym not in uni:
                    uni[sym] = {
                        "name": str(row[name_col[0]]).strip(),
                        "sector": SECTOR_MAP.get(str(row[sec_col[0]]).strip(), None) if sec_col else None,
                        "index": "Nasdaq-100",
                    }
                    n += 1
                else:
                    uni[sym]["index"] += " · Nasdaq-100"
        print(f"[universe] Nasdaq-100 신규: {n} 종목", flush=True)
    except Exception as e:
        print(f"[universe] Nasdaq-100 목록 실패: {e}", flush=True)

    for sym in EXTRA_TICKERS:
        if sym not in uni:
            uni[sym] = {"name": sym, "sector": None, "index": "테마 보강"}
    print(f"[universe] 총 {len(uni)} 종목", flush=True)
    return uni


# ----------------------------------------------------------------------------- 가격/기술적 지표
def sma(s: pd.Series, n: int) -> float | None:
    if len(s) < n:
        return None
    v = s.iloc[-n:].mean()
    return float(v) if pd.notna(v) else None


def rsi(close: pd.Series, n: int = 14) -> float | None:
    if len(close) < n + 1:
        return None
    d = close.diff()
    up = d.clip(lower=0)
    dn = -d.clip(upper=0)
    au = up.ewm(alpha=1 / n, adjust=False).mean()
    ad = dn.ewm(alpha=1 / n, adjust=False).mean()
    last_ad = ad.iloc[-1]
    if last_ad == 0:
        return 100.0 if au.iloc[-1] > 0 else 50.0
    rs = au.iloc[-1] / last_ad
    return float(100 - 100 / (1 + rs))


def stochastic(high: pd.Series, low: pd.Series, close: pd.Series, n=14, k_smooth=3, d_smooth=3):
    if len(close) < n + k_smooth + d_smooth:
        return None, None
    ll = low.rolling(n).min()
    hh = high.rolling(n).max()
    rng = (hh - ll).replace(0, np.nan)
    raw_k = (close - ll) / rng * 100
    k = raw_k.rolling(k_smooth).mean()
    d = k.rolling(d_smooth).mean()
    kv, dv = k.iloc[-1], d.iloc[-1]
    return (float(kv) if pd.notna(kv) else None, float(dv) if pd.notna(dv) else None)


def macd_calc(close: pd.Series):
    if len(close) < 35:
        return None, None, None
    ema12 = close.ewm(span=12, adjust=False).mean()
    ema26 = close.ewm(span=26, adjust=False).mean()
    line = ema12 - ema26
    sig = line.ewm(span=9, adjust=False).mean()
    hist = line - sig
    return float(line.iloc[-1]), float(sig.iloc[-1]), float(hist.iloc[-1])


def adx_calc(high: pd.Series, low: pd.Series, close: pd.Series, n: int = 14):
    if len(close) < 2 * n + 1:
        return None, None, None
    up = high.diff()
    dn = -low.diff()
    plus_dm = np.where((up > dn) & (up > 0), up, 0.0)
    minus_dm = np.where((dn > up) & (dn > 0), dn, 0.0)
    tr = pd.concat([high - low, (high - close.shift()).abs(), (low - close.shift()).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / n, adjust=False).mean()
    pdi = 100 * pd.Series(plus_dm, index=high.index).ewm(alpha=1 / n, adjust=False).mean() / atr
    mdi = 100 * pd.Series(minus_dm, index=high.index).ewm(alpha=1 / n, adjust=False).mean() / atr
    dx = 100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)
    adx = dx.ewm(alpha=1 / n, adjust=False).mean()
    v = adx.iloc[-1]
    return (float(v) if pd.notna(v) else None,
            float(pdi.iloc[-1]) if pd.notna(pdi.iloc[-1]) else None,
            float(mdi.iloc[-1]) if pd.notna(mdi.iloc[-1]) else None)


def pct_ret(close: pd.Series, n: int) -> float | None:
    if len(close) < n + 1:
        return None
    a = close.iloc[-n - 1]
    b = close.iloc[-1]
    if pd.isna(a) or pd.isna(b) or a == 0:
        return None
    return float((b / a - 1) * 100)


def download_prices(tickers: list[str]) -> pd.DataFrame:
    out = []
    chunk = 50
    for i in range(0, len(tickers), chunk):
        part = tickers[i:i + chunk]
        for attempt in range(3):
            try:
                df = yf.download(part, period="5y", interval="1d", group_by="ticker",
                                 threads=True, progress=False, auto_adjust=True)
                if isinstance(df.columns, pd.MultiIndex):
                    out.append(df)
                elif len(part) == 1:
                    out.append(pd.concat({part[0]: df}, axis=1))
                break
            except Exception as e:
                print(f"[prices] {i}~ 실패 ({attempt+1}/3): {str(e)[:120]}", flush=True)
                time.sleep(2 * (attempt + 1))
        print(f"[prices] {min(i+chunk, len(tickers))}/{len(tickers)}", flush=True)
    if not out:
        raise RuntimeError("가격 데이터를 하나도 받지 못했습니다.")
    full = pd.concat(out, axis=1)
    if isinstance(full.columns, pd.MultiIndex):
        full = full.sort_index(level=0, axis=1) if False else full
        full = full.loc[:, ~full.columns.duplicated()]
    return full


def download_weekly(tickers: list[str]) -> dict[str, pd.Series]:
    """주봉 종가 10년치(약 520주) — 150주·300주선 계산용. {ticker: 주봉 종가 Series}"""
    frames: list[pd.DataFrame] = []
    chunk = 50
    for i in range(0, len(tickers), chunk):
        part = tickers[i:i + chunk]
        for attempt in range(3):
            try:
                df = yf.download(part, period="10y", interval="1wk", group_by="ticker",
                                 threads=True, progress=False, auto_adjust=True)
                if isinstance(df.columns, pd.MultiIndex):
                    frames.append(df)
                elif len(part) == 1:
                    frames.append(pd.concat({part[0]: df}, axis=1))
                break
            except Exception as e:
                print(f"[weekly] {i}~ 실패 ({attempt+1}/3): {str(e)[:120]}", flush=True)
                time.sleep(2 * (attempt + 1))
        print(f"[weekly] {min(i+chunk, len(tickers))}/{len(tickers)}", flush=True)

    out: dict[str, pd.Series] = {}
    for df in frames:
        if not isinstance(df.columns, pd.MultiIndex):
            continue
        for sym in set(df.columns.get_level_values(0)):
            try:
                block = df[sym]
                if "Close" not in block.columns:
                    continue
                s = block["Close"].dropna()
            except Exception:
                continue
            if not len(s):
                continue
            if sym in out:
                s = pd.concat([out[sym], s])
                s = s[~s.index.duplicated(keep="last")].sort_index()
            out[sym] = s
    print(f"[weekly] 주봉 수집 {len(out)} 종목", flush=True)
    return out


def calc_technicals(sub: pd.DataFrame, wk_close: pd.Series | None = None) -> dict | None:
    try:
        close = sub["Close"].dropna()
        high = sub["High"].reindex(close.index).ffill()
        low = sub["Low"].reindex(close.index).ffill()
    except Exception:
        return None
    if close.empty:
        return None
    price = float(close.iloc[-1])
    ma150, ma300 = sma(close, 150), sma(close, 300)

    # 주봉 150주·300주선 — 10년 주봉(약 520주)을 우선 쓰고, 없으면 일봉을 주봉으로 리샘플
    w150 = w300 = None
    try:
        wk = wk_close.dropna() if wk_close is not None else pd.Series(dtype=float)
        if len(wk) < 30:
            wk = close.resample("W-FRI").last().dropna()
        w150 = sma(wk, 150)
        w300 = sma(wk, 300)
    except Exception:
        w150 = w300 = None

    r1, r3, r6, r12 = (pct_ret(close, 21), pct_ret(close, 63),
                       pct_ret(close, 126), pct_ret(close, 252))
    k, d = stochastic(high, low, close)
    m, s, h = macd_calc(close)
    ax, pdi, mdi = adx_calc(high, low, close)

    hi52 = float(close.iloc[-252:].max()) if len(close) >= 60 else None
    lo52 = float(close.iloc[-252:].min()) if len(close) >= 60 else None

    # 스파크라인: 최근 1년 종가를 60개 점으로 다운샘플
    win = close.iloc[-252:]
    if len(win) > 60:
        idx = np.linspace(0, len(win) - 1, 60).round().astype(int)
        spark = [round(float(v), 2) for v in win.iloc[idx].values]
    else:
        spark = [round(float(v), 2) for v in win.values]

    prev = float(close.iloc[-2]) if len(close) >= 2 else None

    # 단기 흐름 — 원본 일봉 종가에서 정확한 거래일 수익률(2·3·5거래일)을 계산한다
    # (스파크라인은 60점 다운샘플이라 점 간격이 약 4.3거래일이므로 대용 금지)
    ret2d, ret3d, ret5d = pct_ret(close, 2), pct_ret(close, 3), pct_ret(close, 5)
    # 전일 값 — 전일 종가까지의 일봉으로 RSI(14)·300일선 이격을 그대로 다시 계산
    rsi_prev = rsi(close.iloc[:-1]) if len(close) >= 16 else None
    ma300_prev = sma(close.iloc[:-1], 300)
    d300_prev = ((prev / ma300_prev - 1) * 100) if (prev and ma300_prev) else None

    return {
        "price": round(price, 2),
        "prevClose": round(prev, 2) if prev else None,
        "dayChangePct": round((price / prev - 1) * 100, 2) if prev else None,
        "ret2d": round(ret2d, 2) if ret2d is not None else None,
        "ret3d": round(ret3d, 2) if ret3d is not None else None,
        "ret5d": round(ret5d, 2) if ret5d is not None else None,
        "ret1m": round(r1, 2) if r1 is not None else None,
        "ret3m": round(r3, 2) if r3 is not None else None,
        "ret6m": round(r6, 2) if r6 is not None else None,
        "ret12m": round(r12, 2) if r12 is not None else None,
        "ma150": round(ma150, 2) if ma150 else None,
        "ma300": round(ma300, 2) if ma300 else None,
        "ma150Dev": round((price / ma150 - 1) * 100, 2) if ma150 else None,
        "ma300Dev": round((price / ma300 - 1) * 100, 2) if ma300 else None,
        "ma300DevPrev": round(d300_prev, 2) if d300_prev is not None else None,
        "w150": round(w150, 2) if w150 else None,
        "w150Dev": round((price / w150 - 1) * 100, 2) if w150 else None,
        "w300": round(w300, 2) if w300 else None,
        "w300Dev": round((price / w300 - 1) * 100, 2) if w300 else None,
        "above150": bool(ma150 and price > ma150),
        "above300": bool(ma300 and price > ma300),
        "aboveW150": bool(w150 and price > w150),
        "aboveW300": bool(w300 and price > w300),
        "goldenAlign": bool(ma150 and ma300 and ma150 > ma300),
        "rsi14": round(rsi(close), 1) if rsi(close) is not None else None,
        "rsi14Prev": round(rsi_prev, 1) if rsi_prev is not None else None,
        "stochK": round(k, 1) if k is not None else None,
        "stochD": round(d, 1) if d is not None else None,
        "macd": round(m, 2) if m is not None else None,
        "macdSignal": round(s, 2) if s is not None else None,
        "macdHist": round(h, 2) if h is not None else None,
        "adx14": round(ax, 1) if ax is not None else None,
        "plusDi": round(pdi, 1) if pdi is not None else None,
        "minusDi": round(mdi, 1) if mdi is not None else None,
        "high52": round(hi52, 2) if hi52 else None,
        "low52": round(lo52, 2) if lo52 else None,
        "fromHigh52": round((price / hi52 - 1) * 100, 2) if hi52 else None,
        "spark": spark,
        "asOf": close.index[-1].strftime("%Y-%m-%d"),
    }


# ----------------------------------------------------------------------------- 펀더멘털
def _num(v):
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return f


def fetch_fundamentals(sym: str, use_cache: bool = True) -> dict:
    cache_file = CACHE_DIR / f"{sym.replace('/', '_')}.json"
    if use_cache and cache_file.exists():
        age_h = (time.time() - cache_file.stat().st_mtime) / 3600
        if age_h < 20:
            try:
                return json.loads(cache_file.read_text())
            except Exception:
                pass

    out: dict = {"ticker": sym, "ok": False, "info": {}, "earnings": {}, "roic": None, "err": None}
    t = yf.Ticker(sym)
    for attempt in range(3):
        try:
            info = t.get_info() or {}
            out["info"] = info
            out["ok"] = bool(info)
            break
        except Exception as e:
            out["err"] = str(e)[:200]
            time.sleep(1.5 * (attempt + 1))

    # 최근 분기 EPS 서프라이즈
    try:
        ed = t.earnings_dates
        if ed is not None and len(ed):
            ed = ed.copy()
            ed.index = pd.to_datetime(ed.index)
            past = ed[ed.index <= pd.Timestamp.now(tz=ed.index.tz)]
            past = past[past["Reported EPS"].notna()] if "Reported EPS" in past.columns else past.iloc[0:0]
            if len(past):
                row = past.sort_index().iloc[-1]
                out["earnings"] = {
                    "date": row.name.strftime("%Y-%m-%d"),
                    "epsEstimate": _num(row.get("EPS Estimate")),
                    "epsActual": _num(row.get("Reported EPS")),
                    "surprisePct": _num(row.get("Surprise(%)")),
                }
            nxt = ed[ed.index > pd.Timestamp.now(tz=ed.index.tz)]
            if len(nxt):
                out["nextEarnings"] = nxt.sort_index().index[0].strftime("%Y-%m-%d")
    except Exception as e:
        out["earningsErr"] = str(e)[:120]

    # ROIC = NOPAT(TTM) / (총자산 - 유동부채)
    try:
        inc = t.quarterly_income_stmt
        bal = t.quarterly_balance_sheet
        ebit = None
        for key in ("EBIT", "Operating Income", "Normalized EBITDA"):
            if key in inc.index:
                vals = inc.loc[key].dropna().iloc[:4]
                if len(vals) >= 4:
                    ebit = float(vals.sum())
                    break
        if ebit is not None and "Total Assets" in bal.index:
            ta = bal.loc["Total Assets"].dropna()
            cl = bal.loc["Current Liabilities"].dropna() if "Current Liabilities" in bal.index else pd.Series(dtype=float)
            if len(ta):
                assets = float(ta.iloc[0])
                cur_liab = float(cl.iloc[0]) if len(cl) else 0.0
                ic = assets - cur_liab
                if ic > 0:
                    out["roic"] = round(ebit * (1 - 0.21) / ic * 100, 2)
    except Exception:
        pass

    try:
        cache_file.write_text(json.dumps(out))
    except Exception:
        pass
    return out


def build_stock(sym: str, meta: dict, tech: dict, fund: dict) -> dict | None:
    info = fund.get("info") or {}
    if not tech:
        return None
    price = tech["price"]
    mc = _num(info.get("marketCap"))

    roe = _num(info.get("returnOnEquity"))
    roa = _num(info.get("returnOnAssets"))
    roic = fund.get("roic")
    opm = _num(info.get("operatingMargins"))
    fcf = _num(info.get("freeCashflow"))
    fcf_yield = (fcf / mc * 100) if (fcf is not None and mc and mc > 0) else None
    pe_t = _num(info.get("trailingPE"))
    pe_f = _num(info.get("forwardPE"))
    ev_ebitda = _num(info.get("enterpriseToEbitda"))
    pb = _num(info.get("priceToBook"))
    ps = _num(info.get("priceToSalesTrailing12Months"))
    # dividendYield 는 yfinance 버전에 따라 퍼센트(2.08)로 오고,
    # trailingAnnualDividendYield 는 소수(0.021)로 온다 → 퍼센트로 통일
    ty = _num(info.get("trailingAnnualDividendYield"))
    if ty is not None:
        div_yield = round(ty * 100, 2)
    else:
        div_yield = _num(info.get("dividendYield"))
    beta = _num(info.get("beta"))
    tgt = _num(info.get("targetMeanPrice"))
    target_upside = ((tgt / price - 1) * 100) if (tgt and price) else None

    rev_g = _num(info.get("revenueGrowth"))
    ni_g = _num(info.get("earningsGrowth"))
    if ni_g is None:
        ni_g = _num(info.get("earningsQuarterlyGrowth"))
    eps_q_g = _num(info.get("earningsQuarterlyGrowth"))

    earnings = fund.get("earnings") or {}
    sector = info.get("sector") or meta.get("sector")
    sector = SECTOR_MAP.get(sector, sector) if sector else None

    def pct(v):
        return round(v * 100, 2) if v is not None else None

    # 실적 발표 임박(D-N) — 다음 실적일(미국장 발표일)까지 남은 일수 (한국 시각 오늘 기준)
    next_earnings = fund.get("nextEarnings")
    days_to_earnings = None
    if next_earnings:
        try:
            delta = (datetime.strptime(next_earnings, "%Y-%m-%d").date() - datetime.now(KST).date()).days
            if delta >= 0:
                days_to_earnings = delta
        except Exception:
            days_to_earnings = None

    return {
        "ticker": sym,
        "name": info.get("longName") or info.get("shortName") or meta.get("name") or sym,
        "sector": sector,
        "sectorKo": SECTOR_KO.get(sector, sector or "기타"),
        "industry": info.get("industry"),
        "index": meta.get("index"),
        "marketCap": mc,
        "currency": info.get("currency") or "USD",
        "technical": tech,
        "quality": {
            "roe": pct(roe),
            "roa": pct(roa),
            "roic": roic,
            "opMargin": pct(opm),
            "fcfYield": round(fcf_yield, 2) if fcf_yield is not None else None,
            "peTrailing": round(pe_t, 2) if pe_t else None,
            "peForward": round(pe_f, 2) if pe_f else None,
            "evEbitda": round(ev_ebitda, 2) if ev_ebitda else None,
            "pb": round(pb, 2) if pb else None,
            "ps": round(ps, 2) if ps else None,
        },
        "earnings": {
            "epsSurprise": earnings.get("surprisePct"),
            "epsEstimate": earnings.get("epsEstimate"),
            "epsActual": earnings.get("epsActual"),
            "reportDate": earnings.get("date"),
            "nextEarnings": next_earnings,
            "daysToEarnings": days_to_earnings,
            "earningsSoon": bool(days_to_earnings is not None and days_to_earnings <= EARNINGS_SOON_DAYS),
            "revenueGrowth": pct(rev_g),
            "netIncomeGrowth": pct(ni_g),
            "epsQuarterlyGrowth": pct(eps_q_g),
            "targetPrice": round(tgt, 2) if tgt else None,
            "targetUpside": round(target_upside, 2) if target_upside is not None else None,
        },
        "extra": {
            "dividendYield": div_yield,
            "beta": round(beta, 2) if beta else None,
            "avgVolume": _num(info.get("averageVolume")),
            "employees": _num(info.get("fullTimeEmployees")),
        },
    }


# ----------------------------------------------------------------------------- 팩터 점수
QUALITY_METRICS = [
    # (key, direction)  +1 = 높을수록 좋음, -1 = 낮을수록 좋음
    ("quality.roe", +1), ("quality.roa", +1), ("quality.roic", +1),
    ("quality.opMargin", +1), ("quality.fcfYield", +1),
    ("quality.peTrailing", -1), ("quality.peForward", -1),
    ("quality.evEbitda", -1), ("quality.pb", -1), ("quality.ps", -1),
]
MOMENTUM_METRICS = [
    ("technical.ret1m", +1), ("technical.ret3m", +1), ("technical.ret6m", +1),
    ("technical.ret12m", +1), ("technical.ma150Dev", +1),
    ("technical.ma300Dev", +1), ("technical.w150Dev", +1),
]
EARNINGS_METRICS = [
    ("earnings.epsSurprise", +1), ("earnings.revenueGrowth", +1),
    ("earnings.netIncomeGrowth", +1), ("earnings.targetUpside", +1),
]
MIN_COVERAGE = {"quality": 3, "momentum": 4, "earnings": 2}


def get_path(d: dict, path: str):
    cur = d
    for part in path.split("."):
        if not isinstance(cur, dict):
            return None
        cur = cur.get(part)
    return cur


def add_factor_scores(stocks: list[dict]) -> None:
    sets = {"quality": QUALITY_METRICS, "momentum": MOMENTUM_METRICS, "earnings": EARNINGS_METRICS}

    for factor, metrics in sets.items():
        pct_cols = []
        for key, direction in metrics:
            vals = pd.Series([get_path(s, key) for s in stocks], dtype="float64")
            # 손실 기업 PER 등 비정상 밸류에이션은 밸류 팩터에서 제외
            if key in ("quality.peTrailing", "quality.peForward", "quality.evEbitda", "quality.pb", "quality.ps"):
                vals = vals.where(vals > 0)
            if vals.notna().sum() < 30:
                continue
            rank = vals.rank(pct=True, na_option="keep") * 100
            if direction < 0:
                rank = 100 - rank
            col = f"__{factor}_{key}"
            for s, v in zip(stocks, rank):
                s.setdefault("_pct", {})[key] = None if pd.isna(v) else round(float(v), 1)
            pct_cols.append(key)

        for s in stocks:
            p = s.get("_pct", {})
            got = [p[k] for k, _ in metrics if k in pct_cols and p.get(k) is not None]
            s.setdefault("scores", {})[factor] = round(sum(got) / len(got), 1) if len(got) >= MIN_COVERAGE[factor] else None
            s["scores"][f"{factor}Coverage"] = f"{len(got)}/{len(metrics)}"

    for s in stocks:
        p = s.pop("_pct", {})
        sc = s["scores"]
        avail = [(k, sc.get(k)) for k in ("quality", "momentum", "earnings") if sc.get(k) is not None]
        s["scores"]["available"] = len(avail)
        s["scores"]["base"] = round(sum(v for _, v in avail) / len(avail), 1) if avail else None
        s["pcts"] = p


# ----------------------------------------------------------------------------- 옵션 예상 변동폭 (MarketData.app)
def _num_or_none(v):
    if v is None or isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def _pe_points(pe):
    f = _num_or_none(pe)
    if f is None or f <= 0:
        return 0.0
    if f <= 12:
        return 25.0
    if f >= 40:
        return 0.0
    return 25 * (40 - f) / 28


def fetch_holdings_tickers() -> list[str]:
    """포트폴리오 관리 앱이 공개하는 보유 티커 목록(수량·평단 없음). 실패 시 빈 목록."""
    try:
        r = requests.get(HOLDINGS_URL, headers=UA, timeout=15)
        r.raise_for_status()
        data = r.json()
        if isinstance(data, list):
            return [str(x).strip().upper() for x in data if isinstance(x, str) and x.strip()]
    except Exception as e:  # noqa: BLE001
        print(f"[opt] 보유 티커 목록 조회 실패: {str(e)[:120]}", flush=True)
    return []


def app_total_score(s: dict) -> float | None:
    """app.js totalScore 와 같은 가중 종합점수(한박자 선행 기본 세팅 25·35·40)."""
    sc = s.get("scores") or {}
    got = [(w, sc.get(k)) for k, w in APP_WEIGHTS.items() if sc.get(k) is not None]
    if not got:
        return None
    return sum(w * v for w, v in got) / sum(w for w, _ in got)


def is_lead_setup(s: dict) -> bool:
    """app.js isLeadSetup 과 같은 '한박자 선행' 필터."""
    t = s.get("technical") or {}
    e = s.get("earnings") or {}
    eps, rsi, d300 = e.get("epsSurprise"), t.get("rsi14"), t.get("ma300Dev")
    if eps is None or eps <= 0:
        return False
    if rsi is None or rsi < 40 or rsi > 65:
        return False
    if d300 is None or d300 > 20 or d300 < -12:
        return False
    if not (t.get("above300") is True or t.get("goldenAlign") is True):
        return False
    if t.get("ret12m") is not None and t["ret12m"] >= 100:
        return False
    return True


def recommendation_picks(lead_rows: list[tuple[float, dict]], limit: int = 6) -> list[str]:
    """app.js buildRecs 의 선별 규칙(균형 점수·별점·섹터 최대 2)을 이식 — ⭐ 종목 추천에 보이는 6종목."""
    picked = []
    for score, s in lead_rows:
        t = s.get("technical") or {}
        q = s.get("quality") or {}
        e = s.get("earnings") or {}
        eps, rsi, d300 = e.get("epsSurprise"), t.get("rsi14"), t.get("ma300Dev")
        pe, pef = q.get("peTrailing"), q.get("peForward")
        quant_pt = _clamp(score / 100, 0, 1) * 25
        earn_pt = _clamp(eps / 30, 0, 1) * 25 if isinstance(eps, (int, float)) else 0
        value_pt = max(_pe_points(pe), _pe_points(pef) * 0.9)
        rsi_pt = _clamp(25 - abs(rsi - 47) * 2.2, 0, 25) if isinstance(rsi, (int, float)) else 12
        dev_pt = _clamp(25 - abs(d300 - 5) * 1.3, 0, 25) if isinstance(d300, (int, float)) else 12
        entry_pt = 0.55 * rsi_pt + 0.45 * dev_pt
        pick = round((quant_pt * 0.35 + earn_pt * 0.25 + value_pt * 0.25 + entry_pt * 0.15) * 4 * 10) / 10
        stars = 0.0
        stars += 1 if score >= 70 else (0.5 if score >= 60 else 0)
        stars += 1 if isinstance(eps, (int, float)) and eps >= 15 else (0.5 if isinstance(eps, (int, float)) and eps >= 8 else 0)
        stars += 1 if isinstance(rsi, (int, float)) and 40 <= rsi <= 55 else (0.5 if isinstance(rsi, (int, float)) and rsi <= 60 else 0)
        stars += 1 if isinstance(pe, (int, float)) and 0 < pe <= 20 else (0.5 if isinstance(pe, (int, float)) and pe <= 30 else 0)
        stars += 1 if isinstance(d300, (int, float)) and 0 <= d300 <= 12 else (0.5 if isinstance(d300, (int, float)) and (-5 <= d300 < 0 or 12 < d300 <= 17) else 0)
        if isinstance(pe, (int, float)) and pe > 60:
            continue
        if isinstance(rsi, (int, float)) and rsi > 60:
            continue
        if isinstance(score, (int, float)) and score < 50:
            continue
        picked.append((stars, pick, s["ticker"], s.get("sectorKo") or "기타",
                       str(s.get("name") or "").strip().lower()))
    picked.sort(key=lambda x: (-x[0], -x[1]))   # 파이썬 정렬은 안정 정렬 — 동점은 종합점수 순 유지
    out, per_sector, seen_names = [], {}, set()
    for _stars, _pick, tk, sec, nm in picked:
        if nm and nm in seen_names:      # app.js buildRecs 와 같게 같은 회사명(예: FOX·FOXA)은 한 번만
            continue
        if per_sector.get(sec, 0) >= 2:
            continue
        per_sector[sec] = per_sector.get(sec, 0) + 1
        if nm:
            seen_names.add(nm)
        out.append(tk)
        if len(out) >= limit:
            break
    return out


def select_option_targets(stocks: list[dict], holdings: list[str], budget: int = OPTION_TARGET_MAX) -> tuple[list[str], dict]:
    """옵션 체인을 조회할 종목 ≤ budget — 보유 → 한박자 선행 TOP 10 → ⭐ 종목 추천 → 종합점수 상위 순."""
    by_tk = {s["ticker"]: s for s in stocks}
    lead_rows = []
    for s in stocks:
        if is_lead_setup(s):
            sc = app_total_score(s)
            if sc is not None:
                lead_rows.append((sc, s))
    lead_rows.sort(key=lambda x: -x[0])
    all_ranked = sorted(
        [(app_total_score(s), s["ticker"]) for s in stocks if app_total_score(s) is not None],
        key=lambda x: -x[0],
    )
    picked: list[str] = []
    why: dict[str, str] = {}

    def add(tk: str, reason: str) -> None:
        if tk in by_tk and tk not in why and len(picked) < budget:
            picked.append(tk)
            why[tk] = reason

    for tk in holdings:
        add(str(tk).upper(), "보유")
    for _, s in lead_rows[:10]:
        add(s["ticker"], "한박자 선행 TOP 10")
    for tk in recommendation_picks(lead_rows, 6):
        add(tk, "종목 추천")
    for _, tk in all_ranked:
        if len(picked) >= budget:
            break
        add(tk, "종합 점수 상위")
    return picked, why


class OptionQuota:
    """MarketData.app 크레딧 사용량 추적 — 하루 OPTION_BUDGET 을 넘기지 않는다."""

    def __init__(self, budget: int):
        self.budget = budget
        self.used = 0
        self.requests = 0
        self.remaining = None
        self.expired = False
        self.date = None   # API 가 허용하는 최신 확정 세션 (체험/무료 플랜은 최대 1거래일 지연)
        self.omit_date = False    # date 파라미터 생략 모드 — 마지막 수단(실시간 체인은 계약 수만큼 크레딧)
        self.date_confirmed = False  # 어느 날짜든 성공 응답을 받았는지 — 이후 404 는 종목에 데이터가 없는 것
        self.session_date = None  # 응답으로 판별한 실제 데이터 세션 기준일 (미국 동부 날짜)

    def can(self, need: int = 1) -> bool:
        return ((not self.expired) and self.used + need <= self.budget
                and (self.remaining is None or self.remaining > need + 1))


def _md_request(url: str, timeout: int = 30):
    """MarketData.app GET — 키는 환경변수에서만 읽어 Authorization 헤더로만 보낸다."""
    key = os.environ.get(MD_KEY_ENV)
    if not key:
        return None, None, {}
    last = (0, {"s": "error", "errmsg": "request failed"}, {})
    for attempt in range(3):
        req = urllib.request.Request(url, headers={
            "Authorization": "Bearer " + key,
            "Accept": "application/json",
            "User-Agent": "quant-investing-collector/1.0",
        })
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                headers = {k.lower(): v for k, v in r.headers.items()}
                try:
                    data = json.loads(r.read().decode("utf-8"))
                except Exception:
                    data = {"s": "error"}
                return r.status, data, headers
        except urllib.error.HTTPError as e:
            headers = {k.lower(): v for k, v in e.headers.items()}
            body = e.read().decode("utf-8", "replace")
            try:
                data = json.loads(body)
            except Exception:
                data = {"s": "error", "errmsg": body[:200]}
            if e.code == 429:
                wait = _num_or_none(headers.get("retry-after")) or (2.0 * (attempt + 1))
                time.sleep(min(max(wait, 1.0), 20.0))
                last = (429, data, headers)
                continue
            return e.code, data, headers
        except Exception as e:  # noqa: BLE001
            last = (0, {"s": "error", "errmsg": str(e)[:160]}, {})
            time.sleep(1.0 + attempt)
    return last


def parse_option_chain(data: dict) -> dict | None:
    """MarketData.app 옵션 체인(컬럼 배열) → ATM 예상 변동폭(±%)."""
    if not isinstance(data, dict) or not isinstance(data.get("optionSymbol"), list) or not data["optionSymbol"]:
        return None
    n = len(data["optionSymbol"])

    def col(k):
        v = data.get(k)
        return v if isinstance(v, list) and len(v) == n else [None] * n

    strike, side, mid, bid, ask, last, iv, dte = (col("strike"), col("side"), col("mid"), col("bid"),
                                                  col("ask"), col("last"), col("iv"), col("dte"))
    exps = col("expiration")
    up = data.get("underlyingPrice")
    spot = _num_or_none(up[0]) if isinstance(up, list) and up else None
    if not spot or spot <= 0:
        return None

    calls: dict[float, dict] = {}
    puts: dict[float, dict] = {}
    for i in range(n):
        k = _num_or_none(strike[i])
        s = str(side[i] or "").lower()
        if not k or k <= 0 or s not in ("call", "put"):
            continue
        m = _num_or_none(mid[i])
        b, a, l = _num_or_none(bid[i]), _num_or_none(ask[i]), _num_or_none(last[i])
        if (m is None or m <= 0) and b and a and b > 0 and a > 0:
            m = (b + a) / 2
        if (m is None or m <= 0) and l and l > 0:
            m = l
        (calls if s == "call" else puts)[k] = {"mid": m, "iv": _num_or_none(iv[i])}

    both = [k for k in calls if k in puts and calls[k]["mid"] and puts[k]["mid"]
            and calls[k]["mid"] > 0 and puts[k]["mid"] > 0]
    if not both:
        return None
    atm_k = min(both, key=lambda k: (abs(k - spot), k))
    straddle = calls[atm_k]["mid"] + puts[atm_k]["mid"]
    dte_v = _num_or_none(dte[0]) if dte and dte[0] is not None else None
    exp_ts = _num_or_none(exps[0]) if exps and exps[0] is not None else None
    expiry = None
    if exp_ts:
        expiry = datetime.fromtimestamp(exp_ts, timezone.utc).strftime("%Y-%m-%d")
    ivs = [x for x in (calls[atm_k]["iv"], puts[atm_k]["iv"]) if x is not None and 0.05 < x < 3]
    atm_iv = sum(ivs) / len(ivs) if ivs else None

    em_pct, method = None, None
    if spot * 0.0015 < straddle < spot * 0.30:
        # ATM 스트래들 ≈ 0.8 × 1σ 기대변동 → 1σ ≈ 스트래들 × 1.25 (파생 레이더와 같은 식)
        em_pct = straddle * 1.25 / spot * 100
        method = "ATM 스트래들 ×1.25 (1σ)"
    if em_pct is None and atm_iv and dte_v and dte_v > 0:
        em_pct = atm_iv * math.sqrt(dte_v / 365.0) * 100
        method = "ATM IV × √(DTE/365)"
    if em_pct is None:
        return None
    return {
        "expectedMovePct": round(em_pct, 2),
        "expiry": expiry,
        "dte": round(dte_v, 1) if dte_v is not None else None,
        "spot": round(spot, 2),
        "atmStrike": atm_k,
        "atmStraddle": round(straddle, 2),
        "atmIvPct": round(atm_iv * 100, 1) if atm_iv else None,
        "method": method,
        "source": "MarketData.app",
    }


def _md_get(sym: str, path: str, params: dict, quota: OptionQuota):
    """MarketData.app GET 1건 — 상태·본문·헤더 반환, 크레딧 소모량·남은 크레딧 기록, 날짜 보정.

    date 는 과거 세션 전용이다(미국 동부 오늘 이후의 날짜는 400 Invalid date). 휴장일·주말은
    404 no_data, 아직 확정 전인 세션은 402(latest available is YYYY-MM-DD)로 오므로 실제 거래일을
    찾을 때까지 날짜를 하루씩(평일 기준) 되돌려 재시도한다. date 를 생략하면 유료 플랜에서는
    실시간 체인이 계약 수만큼 크레딧을 쓰므로 마지막 수단으로만 쓴다.
    """
    for attempt in range(6):
        q = dict(params)
        date = quota.date or params.get("date")
        if quota.omit_date:
            q.pop("date", None)
            date = None
        elif date:
            if str(date)[:10] >= _et_today():
                # 미국 동부 오늘(또는 그 이후) 날짜는 아직 '과거 세션'이 아니다 → 직전 평일로
                date = _prev_weekday(_et_today()) or str(date)[:10]
                quota.date = date
            q["date"] = date
        url = f"{MD_API}/{path}?{urllib.parse.urlencode(q)}"
        status, data, headers = _md_request(url)
        quota.requests += 1
        con = headers.get("x-api-ratelimit-consumed")
        try:
            spent = int(con) if con is not None else 0
        except ValueError:
            spent = 0
        # 헤더의 consumed 는 서버 집계가 한 박자 늦을 때가 있어(0으로 보일 때 있음) 성공 응답은 최소 1크레딧으로 센다
        if status in (200, 203):
            quota.used += max(spent, 1)
            quota.date_confirmed = True
        elif spent > 0:
            quota.used += spent
        rem = headers.get("x-api-ratelimit-remaining")
        if rem is not None:
            try:
                quota.remaining = int(rem)
            except ValueError:
                pass
        if status == 400 and date and not quota.omit_date:
            msg = str((data or {}).get("errmsg") or "")
            if "Invalid date" in msg:
                nd = _prev_weekday(date) if attempt < 4 else None
                if nd:
                    quota.date = nd
                    print(f"[opt] MarketData.app 400 Invalid date({date}) → {nd} 재시도", flush=True)
                    continue
                quota.omit_date = True
                print(f"[opt] MarketData.app 400 Invalid date({date}) → date 생략 후 재시도", flush=True)
                continue
        if status == 404 and date and not quota.date_confirmed and not quota.omit_date:
            if str((data or {}).get("s") or "") == "no_data":
                # 휴장일·주말(또는 아직 데이터 없는 날) → 직전 평일로 되돌려 재시도
                nd = _prev_weekday(date)
                if nd:
                    quota.date = nd
                    print(f"[opt] MarketData.app {date} 데이터 없음 → {nd} 재시도", flush=True)
                    continue
        if status == 402:
            msg = str((data or {}).get("errmsg") or "")
            m = re.search(r"latest available is (\d{4}-\d{2}-\d{2})", msg)
            if m and m.group(1) != date:
                quota.date = m.group(1)
                quota.omit_date = False
                print(f"[opt] MarketData.app 최신 확정 세션 → {quota.date}", flush=True)
                continue
            quota.expired = True
            print(f"[opt] MarketData.app 402: {msg[:120]}", flush=True)
            return 402, data, headers
        if status == 429:
            return 429, data, headers
        return status, data, headers
    return 0, None, {}


def _chain_session_date(data: dict) -> str | None:
    """옵션 체인 응답의 updated(계약 시각, unix 초) 최댓값 → 미국 동부 날짜.

    date 없이 조회하면 플랜이 허용하는 최신 세션(무료: 최근 확정 세션)이 오므로, 응답만으로
    실제 데이터 기준일을 판별해 asOf·DTE 를 맞춘다. 판별 실패 시 None.
    """
    ups = (data or {}).get("updated")
    if not isinstance(ups, list) or not ups:
        return None
    vals = [v for v in (_num_or_none(x) for x in ups) if v and v > 0]
    if not vals:
        return None
    try:
        return datetime.fromtimestamp(max(vals), timezone.utc).astimezone(ET_TZ).strftime("%Y-%m-%d")
    except Exception:
        return None


def pick_option_expiry(expirations: list, chain_date: str):
    """0DTE 제외 · 14~35질 사이의 가장 가까운 만기 1개. 범위 안에 없으면 14질 이후 가장 가까운 만기, 없으면 남은 최단 만기."""
    try:
        base = datetime.strptime(chain_date, "%Y-%m-%d").date()
    except Exception:
        return None, None
    cands = []
    for e in expirations or []:
        try:
            ed = datetime.strptime(str(e)[:10], "%Y-%m-%d").date()
        except Exception:
            continue
        dte = (ed - base).days
        if dte > 0:     # 0DTE 제외
            cands.append((dte, ed.strftime("%Y-%m-%d")))
    if not cands:
        return None, None
    in_range = [c for c in cands if OPTION_MIN_DTE <= c[0] <= OPTION_MAX_DTE]
    if in_range:
        return min(in_range)[1], min(in_range)[0]
    after = [c for c in cands if c[0] >= OPTION_MIN_DTE]
    if after:
        return min(after)[1], min(after)[0]
    return max(cands)[1], max(cands)[0]


def fetch_option_expected_move(sym: str, as_of: str, quota: OptionQuota) -> dict | None:
    """종목 1개 ATM 예상 변동폭 — 만기 목록 1크레딧 → 14~35질 최근 만기 1개 체인 1크레딧 = 총 2크레딧."""
    cache_file = CACHE_DIR / f"opt_{sym.replace('/', '_')}_{as_of}.json"
    if cache_file.exists():
        age_h = (time.time() - cache_file.stat().st_mtime) / 3600
        if age_h < OPTION_CACHE_HOURS:
            try:
                doc = json.loads(cache_file.read_text())
                if isinstance(doc, dict) and doc.get("options"):
                    if quota.session_date is None and doc["options"].get("asOf"):
                        quota.session_date = doc["options"]["asOf"]
                    return doc["options"]
            except Exception:
                pass
    if not quota.can(need=2):
        return None
    qsym = urllib.parse.quote(sym)

    # date 쿼리는 과거 세션 전용 — as_of 가 미국 동부 오늘(또는 그 이후)이면 아직 과거 세션이 아니다.
    # (오늘 날짜를 넘기면 400 Invalid date, date 를 생략하면 유료 플랜 실시간 체인이 계약 수만큼 크레딧)
    # → 미국 동부 오늘 이전의 가장 가까운 평일을 과거 세션 후보로 쓴다. 휴장일이면 404 no_data 로
    #   확인돼 _md_get 이 하루씩 되돌리며 실제 거래일을 찾는다.
    query_date = quota.date or str(as_of)[:10]
    if query_date >= _et_today():
        query_date = _prev_weekday(_et_today()) or query_date

    # 1) 만기 목록 (1크레딧)
    status, data, _headers = _md_get(sym, f"options/expirations/{qsym}/", {"date": query_date}, quota)
    if status not in (200, 203) or not isinstance(data, dict):
        if status not in (404, 402, 429):
            msg = str((data or {}).get("errmsg") or (data or {}).get("s") or "")[:120]
            print(f"[opt] {sym} 만기 목록 응답 {status}: {msg}", flush=True)
        return None
    expirations = data.get("expirations") or []
    chain_date = quota.date or query_date
    expiry, dte = pick_option_expiry(expirations, chain_date)
    if not expiry:
        return None

    # 2) 선택한 만기 1개만 체인 조회 (1크레딧 — 과거 확정 세션 기준 1,000계약당 1크레딧)
    status, data, _headers = _md_get(sym, f"options/chain/{qsym}/",
                                     {"date": chain_date, "expiration": expiry,
                                      "strikeLimit": OPTION_STRIKE_LIMIT}, quota)
    if status not in (200, 203) or not isinstance(data, dict) or data.get("s") not in ("ok", None):
        if status not in (404, 402, 429):
            msg = str((data or {}).get("errmsg") or (data or {}).get("s") or "")[:120]
            print(f"[opt] {sym} 체인 응답 {status}: {msg}", flush=True)
        return None
    parsed = parse_option_chain(data)
    if parsed:
        # 402 로 "최신 확정 세션"이 보정됐거나 date 없이(최신 세션) 조회했을 수 있어
        # 실제 체인 기준일로 asOf·DTE 를 다시 맞춘다
        chain_date = quota.date or (_chain_session_date(data) if quota.omit_date else None) or chain_date
        parsed["asOf"] = chain_date
        quota.session_date = chain_date
        try:
            dte = (datetime.strptime(expiry, "%Y-%m-%d").date()
                   - datetime.strptime(chain_date, "%Y-%m-%d").date()).days
            parsed["dte"] = float(dte)
            if parsed.get("expiry") is None:
                parsed["expiry"] = expiry
        except Exception:
            pass
        try:
            cache_file.write_text(json.dumps({"options": parsed}, ensure_ascii=False))
        except Exception:
            pass
    return parsed


def _option_age_days(opt: dict, ref_date: str) -> int | None:
    """직전 options 의 기준일(asOf)부터 새 데이터 기준일(ref_date)까지 지난 일수."""
    asof = str((opt or {}).get("asOf") or "")[:10]
    try:
        return (datetime.strptime(ref_date[:10], "%Y-%m-%d").date()
                - datetime.strptime(asof, "%Y-%m-%d").date()).days
    except Exception:
        return None


def _prev_options_map(prev_doc: dict | None) -> tuple[dict, str | None]:
    """직전 quant_data.json 에서 {ticker: options} 와 옵션 기준일을 꺼낸다."""
    if not isinstance(prev_doc, dict):
        return {}, None
    prev_meta_asof = ((prev_doc.get("meta") or {}).get("options") or {}).get("asOf")
    out: dict[str, dict] = {}
    for ps in prev_doc.get("stocks") or []:
        if not isinstance(ps, dict):
            continue
        o = ps.get("options")
        if isinstance(o, dict) and o.get("expectedMovePct") is not None:
            if not o.get("asOf") and prev_meta_asof:
                o = dict(o)
                o["asOf"] = prev_meta_asof
            out[ps.get("ticker")] = o
    return out, prev_meta_asof


def enrich_options(stocks: list[dict], as_of: str | None, prev_doc: dict | None = None) -> dict:
    """최종 상위 추천 + 보유 종목에 옵션 예상 변동폭(±%)을 붙인다. 키 없음·실패 시에도 수집은 계속.

    직전 quant_data.json 의 options 는 키가 없거나 그 종목 조회가 실패해도 기준일(as_of)부터
    OPTION_CARRY_DAYS(7)일 미만이면 그대로 유지하고, 7일 이상 오래됐을 때만 비운다.
    """
    meta = {
        "source": "MarketData.app", "asOf": None, "budget": OPTION_BUDGET, "creditsUsed": 0,
        "requests": 0, "targets": [], "ok": 0, "failed": 0, "carriedOver": 0, "droppedStale": 0,
        "targetMax": OPTION_TARGET_MAX, "minDte": OPTION_MIN_DTE, "maxDte": OPTION_MAX_DTE,
        "carryDays": OPTION_CARRY_DAYS, "earningsSoonDays": EARNINGS_SOON_DAYS,
        "note": None,
    }
    prev_by_tk, prev_meta_asof = _prev_options_map(prev_doc)
    ref_date = (as_of or prev_meta_asof or datetime.now(KST).strftime("%Y-%m-%d"))[:10]

    def carry_over() -> None:
        """새로 못 받은 종목은 직전 options 가 신선(< OPTION_CARRY_DAYS일)할 때만 유지."""
        for s in stocks:
            if s.get("options"):
                continue
            prev = prev_by_tk.get(s["ticker"])
            if not prev:
                continue
            age = _option_age_days(prev, ref_date)
            if age is not None and age < OPTION_CARRY_DAYS:
                s["options"] = prev
                meta["carriedOver"] += 1
            else:
                meta["droppedStale"] += 1

    if not os.environ.get(MD_KEY_ENV):
        carry_over()
        meta["asOf"] = prev_meta_asof
        meta["note"] = (f"{MD_KEY_ENV} 환경변수가 없어 직전 options {meta['carriedOver']}종목 유지"
                        f"(7일 경과 {meta['droppedStale']}종목 제외, 새 조회 없음)")
        print(f"[opt] {meta['note']}", flush=True)
        return meta
    if not as_of:
        carry_over()
        meta["asOf"] = prev_meta_asof
        meta["note"] = "기준일(as_of) 없음 — 새 옵션 수집 생략"
        return meta

    holdings = fetch_holdings_tickers()
    targets, why = select_option_targets(stocks, holdings)
    meta["targets"] = [{"ticker": tk, "reason": why.get(tk)} for tk in targets]
    meta["holdingsInUniverse"] = [tk for tk in holdings if any(s["ticker"] == tk for s in stocks)]
    by_tk = {s["ticker"]: s for s in stocks}
    quota = OptionQuota(OPTION_BUDGET)
    ok = 0
    for i, tk in enumerate(targets):
        if not quota.can(need=2):
            print(f"[opt] 크레딧 한도({OPTION_BUDGET}, 종목당 2크레딧) 도달 — 남은 {len(targets) - i}종목 생략", flush=True)
            break
        try:
            opt = fetch_option_expected_move(tk, as_of, quota)
        except Exception as e:  # noqa: BLE001
            opt = None
            print(f"[opt] {tk} 실패: {str(e)[:120]}", flush=True)
        if opt:
            by_tk[tk]["options"] = opt
            ok += 1
            print(f"[opt] {tk} ±{opt['expectedMovePct']:.2f}% · {opt.get('expiry')} 만기({opt.get('dte')}일) · "
                  f"ATM ${opt.get('atmStrike')} · {opt.get('method')}", flush=True)
        else:
            meta["failed"] += 1
    # 키가 있더라도 조회 실패·대상 밖 종목은 직전 options 가 신선하면 유지
    carry_over()
    meta["creditsUsed"] = quota.used
    meta["requests"] = quota.requests
    meta["ok"] = ok
    if quota.date:
        meta["asOf"] = quota.date
    elif quota.session_date:
        # date 없이 조회한 경우 응답(updated)에서 판별한 실제 세션 기준일
        meta["asOf"] = quota.session_date
    elif ok == 0 and meta["carriedOver"]:
        meta["asOf"] = prev_meta_asof
    else:
        meta["asOf"] = as_of
    if meta["carriedOver"]:
        meta["note"] = f"직전 options {meta['carriedOver']}종목 유지(7일 미만) · 7일 경과 {meta['droppedStale']}종목 제외"
    print(f"[opt] 옵션 예상 변동폭 새로 {ok}/{len(targets)}종목 · 직전 유지 {meta['carriedOver']}종목"
          f"(7일 경과 제외 {meta['droppedStale']}) · 크레딧 {quota.used} 사용(한도 {OPTION_BUDGET}) · "
          f"기준일 {meta['asOf']}", flush=True)
    return meta


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="테스트용: 앞에서 N 종목만")
    ap.add_argument("--no-cache", action="store_true")
    args = ap.parse_args()

    t_start = time.time()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)

    uni = fetch_universe()
    tickers = list(uni.keys())
    if args.limit:
        tickers = tickers[: args.limit]
    print(f"[collect] 대상 {len(tickers)} 종목", flush=True)

    px = download_prices(tickers)
    wk_px = download_weekly(tickers)
    avail_tickers = set(px.columns.get_level_values(0)) if isinstance(px.columns, pd.MultiIndex) else set()
    missing = [t for t in tickers if t not in avail_tickers]
    print(f"[prices] 수집 {len(avail_tickers)} / 누락 {len(missing)}: {missing[:15]}", flush=True)

    technicals: dict[str, dict] = {}
    for sym in tickers:
        if sym not in avail_tickers:
            continue
        try:
            tech = calc_technicals(px[sym], wk_px.get(sym))
        except Exception as e:
            print(f"[tech] {sym} 실패: {str(e)[:100]}", flush=True)
            tech = None
        if tech:
            technicals[sym] = tech
    print(f"[tech] 기술적 지표 계산 {len(technicals)} 종목", flush=True)

    # as-of: 가장 최근 거래일
    as_of = max(t["asOf"] for t in technicals.values()) if technicals else None

    funds: dict[str, dict] = {}
    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = {ex.submit(fetch_fundamentals, s, not args.no_cache): s for s in technicals}
        done = 0
        for f in as_completed(futs):
            sym = futs[f]
            done += 1
            try:
                funds[sym] = f.result()
            except Exception as e:
                funds[sym] = {"ok": False, "info": {}, "err": str(e)[:200]}
            if done % 50 == 0:
                print(f"[fund] {done}/{len(futs)}", flush=True)

    stocks = []
    for sym, tech in technicals.items():
        try:
            st = build_stock(sym, uni.get(sym, {}), tech, funds.get(sym, {}))
        except Exception as e:
            print(f"[build] {sym} 실패: {str(e)[:120]}", flush=True)
            st = None
        if st:
            stocks.append(st)

    # 0원/비정상 가격 제외
    stocks = [s for s in stocks if s["technical"]["price"] and s["technical"]["price"] > 0]
    add_factor_scores(stocks)

    stocks.sort(key=lambda s: (-(s["scores"].get("base") or -1), s["ticker"]))

    leaders = {}
    for factor in ("quality", "momentum", "earnings"):
        cands = [s for s in stocks if s["scores"].get(factor) is not None]
        if cands:
            top = max(cands, key=lambda s: s["scores"][factor])
            leaders[factor] = {"ticker": top["ticker"], "name": top["name"],
                               "score": top["scores"][factor],
                               "sector": top["sectorKo"], "price": top["technical"]["price"]}

    payload = {
        "meta": {
            "app": "퀀트투자",
            "generated_at": datetime.now(KST).strftime("%Y-%m-%d %H:%M KST"),
            "as_of": as_of,
            "universe": len(uni),
            "count": len(stocks),
            "withFundamentals": sum(1 for s in stocks if any(v is not None for v in s["quality"].values())),
            "withW300": sum(1 for s in stocks if s["technical"].get("w300Dev") is not None),
            "missing": missing,
            "weightsDefault": {"quality": 40, "momentum": 35, "earnings": 25},
            "leaders": leaders,
            "sources": ["Yahoo Finance (yfinance)", "Wikipedia S&P 500 / Nasdaq-100 목록",
                        "market-crash-alert · prophet(GICS 25+3=28개 산업군·스마트머니) · derivatives-radar 공개 JSON (교차 컨텍스트)",
                        "SEC EDGAR Form 4 내부자 · ETF 자금흐름 근사 · yfinance 실적 서프라이즈/애널리스트 목표가 변경 (prophet 경유)",
                        "MarketData.app 옵션 체인(최근 주간 만기 ATM 예상 변동폭 ±%) · portfolio-manager sec_tickers.json 보유 티커",
                        "yfinance 다음 실적일(실적 임박 D-N, 14일 이내)"],
            "notes": "모든 수치는 무료 소스에서 수집한 실제 데이터이며, 수집 불가 항목은 null 입니다. crossContext 는 다른 앱 공개 JSON을 함께 읽은 참고용 교차 값이고 기존 4팩터 점수 공식과는 별개입니다. options 는 MarketData.app 옵션 체인 기준 ATM 1σ 예상 변동폭이며 하루 30크레딧 이내로 상위 추천·보유 종목만 조회합니다.",
        },
        "stocks": stocks,
    }

    # 🔗 다른 앱 공개 JSON 과의 교차 컨텍스트 (실패해도 수집·점수는 그대로 진행)
    print("[cross] market-crash-alert · prophet · derivatives-radar 교차 컨텍스트...", flush=True)
    try:
        cctx = build_cross_context()
        n_cross = attach_cross_context(payload, cctx)
        cm = payload["meta"]["crossContext"]
        cr = cm.get("crash") or {}
        sm_meta = cm.get("smartMoney") or {}
        print(f"[cross] 크래시 {cr.get('score')}/100 {cr.get('band_label') or ''} · 섹터 {len(cm.get('sectors') or {})}개 "
              f"· 스마트머니 {sm_meta.get('sectors', 0)}개 섹터/{sm_meta.get('tickers', 0)}종목 "
              f"· 파생 {cm['derivatives'].get('symbols')}종목 · crossContext {n_cross}종목"
              + (f" · 경고 {cm['errors']}" if cm.get("errors") else ""), flush=True)
    except Exception as e:  # noqa: BLE001
        print(f"[cross] 교차 컨텍스트 생략(오류): {str(e)[:160]}", flush=True)

    # 📈 MarketData.app 옵션 예상 변동폭(±%) — 실패해도 수집·점수는 그대로 진행
    # 직전 quant_data.json 은 키 없음·조회 실패 시 옵션 보존(7일 미만) 폴백에 쓰고, 그 밖에는 쓰지 않는다.
    prev_doc = None
    try:
        if OUT_PATH.exists():
            prev_doc = json.loads(OUT_PATH.read_text(encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        print(f"[opt] 직전 데이터 읽기 실패(보존 폴백 없음): {str(e)[:120]}", flush=True)
    print("[opt] MarketData.app 옵션 예상 변동폭...", flush=True)
    try:
        payload["meta"]["options"] = enrich_options(stocks, as_of, prev_doc)
    except Exception as e:  # noqa: BLE001
        print(f"[opt] 옵션 예상 변동폭 생략(오류): {str(e)[:160]}", flush=True)
        payload["meta"]["options"] = {"source": "MarketData.app", "note": f"오류로 생략: {str(e)[:120]}"}

    OUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size_mb = OUT_PATH.stat().st_size / 1024 / 1024
    print(f"[done] {len(stocks)} 종목 → {OUT_PATH} ({size_mb:.2f} MB) · as_of {as_of} "
          f"· {time.time()-t_start:.0f}s", flush=True)
    if len(stocks) < 150:
        print(f"[warn] 수록 종목이 150개 미만입니다: {len(stocks)}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
