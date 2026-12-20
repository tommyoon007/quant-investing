#!/usr/bin/env python3
"""
퀀트투자 · 멀티팩터 종목 발굴 — 데이터 수집/계산 파이프라인
------------------------------------------------------------
무료 소스(Yahoo Finance via yfinance, Wikipedia 티커 목록)만 사용해
미국 대형·중대형주 유니버스(S&P 500 + Nasdaq-100 + 반도체/AI/비트코인 관련주)의
실제 최신 데이터를 수집하고, 팩터별 백분위 점수를 계산해 data/quant_data.json 을 만든다.

원칙
- 실제로 수집된 값만 저장한다. 수집 실패 종목/항목은 건너뛰거나 null 로 둔다. (더미/추정치 금지)
- 지표는 일봉/주봉 종가에서 직접 계산한다. (RSI, 스토캐스틱, MACD, ADX, 이평선 이격)

사용:  python3 scripts/collect.py [--limit N] [--no-cache]
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone, timedelta
from pathlib import Path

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

    return {
        "price": round(price, 2),
        "prevClose": round(prev, 2) if prev else None,
        "dayChangePct": round((price / prev - 1) * 100, 2) if prev else None,
        "ret1m": round(r1, 2) if r1 is not None else None,
        "ret3m": round(r3, 2) if r3 is not None else None,
        "ret6m": round(r6, 2) if r6 is not None else None,
        "ret12m": round(r12, 2) if r12 is not None else None,
        "ma150": round(ma150, 2) if ma150 else None,
        "ma300": round(ma300, 2) if ma300 else None,
        "ma150Dev": round((price / ma150 - 1) * 100, 2) if ma150 else None,
        "ma300Dev": round((price / ma300 - 1) * 100, 2) if ma300 else None,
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
            "nextEarnings": fund.get("nextEarnings"),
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
                        "SEC EDGAR Form 4 내부자 · ETF 자금흐름 근사 · yfinance 실적 서프라이즈/애널리스트 목표가 변경 (prophet 경유)"],
            "notes": "모든 수치는 무료 소스에서 수집한 실제 데이터이며, 수집 불가 항목은 null 입니다. crossContext 는 다른 앱 공개 JSON을 함께 읽은 참고용 교차 값이고 기존 4팩터 점수 공식과는 별개입니다.",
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
