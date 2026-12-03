# 📊 퀀트투자 · 멀티팩터 종목 발굴

미국 대형·중대형주 **546종목**을 퀄리티·저평가 / 모멘텀·150·300일선 / 어닝 서프라이즈 세 팩터로
횡단면 백분위 채점하고, 가중치를 직접 조절해 실시간으로 순위를 다시 매기는 PWA 스크리너입니다.

- 앱: https://tommyoon007.github.io/quant-investing/
- 데이터: `data/quant_data.json` (Yahoo Finance 실제 시세·재무 데이터, 기준일 표기)
- 홈 화면에 추가하면 오프라인에서도 마지막 데이터로 열립니다. (service worker)

## 화면

| 영역 | 내용 |
|---|---|
| 대시보드 | 기준일 · 스크리닝 종목 수 · 팩터별 1위 카드 (클릭하면 상세) |
| 팩터 가중치 | 퀄리티 / 모멘텀 / 어닝 슬라이더 (0~100, 합계 100% 자동 정규화) + 프리셋 5종 |
| 빠른 프리셋 | 🏆 멀티팩터 TOP · 💎 마법공식 저평가 · 📈 150·300선 돌파·지지 · 🚀 어닝 서프라이즈 · ⚡ 과열 전(RSI 40~65) |
| 필터 | 티커·종목명 검색, 섹터, 시가총액 구간, 정렬(종합/퀄리티/모멘텀/어닝/1년수익률/RSI/PER/시총/서프라이즈) |
| 종목 상세 | 팩터 레이더, 1년 가격 차트, 밸류에이션·퀄리티 백분위, 이평선 이격, RSI·스토캐스틱·MACD·ADX, 실적 서프라이즈 |
| CSV | 현재 필터·정렬 상태 그대로 37개 컬럼 내보내기 (엑셀·삼성노트용, UTF-8 BOM) |

## 팩터 설계

각 지표를 유니버스 내 **백분위(0~100)** 로 정규화하고, 방향(낮을수록 좋은 지표는 반전)을 반영해 팩터 점수를 냅니다.
종합점수 = Σ(가중치 × 팩터점수) / Σ(가중치). 값이 없는 팩터는 분모에서 제외합니다.

| 팩터 | 지표 |
|---|---|
| 퀄리티·저평가 | ROE, ROA, ROIC(NOPAT/투하자본), 영업이익률, FCF 수익률 / PER(TTM·Forward), EV/EBITDA, PBR, PSR |
| 모멘텀·이평선 | 1·3·6·12개월 수익률, 일봉 150일선·300일선 이격률, 주봉 150주선 이격률 |
| 어닝 서프라이즈 | 최근 분기 EPS 서프라이즈(%), 매출 성장률(YoY), 순이익 성장률, 애널리스트 목표가 상승여력 |

기술적 지표(RSI 14, 스토캐스틱 14·3·3, MACD 12·26·9, ADX 14, +DI/−DI)는 일봉 종가에서 직접 계산합니다.

## 데이터 수집

```bash
pip install yfinance pandas numpy requests lxml html5lib beautifulsoup4
python scripts/collect.py            # 전체 유니버스
python scripts/collect.py --limit 30 # 빠른 테스트
python scripts/collect.py --no-cache # 캐시 무시
```

- 유니버스: S&P 500(위키) + Nasdaq-100(위키) + 반도체·AI·비트코인 관련주 보강 목록
- 수집 실패 종목·항목은 **건너뛰거나 null** 로 저장합니다. 추정·더미 값은 넣지 않습니다.
- 개별 종목 펀더멘털은 `scripts/.cache/` 에 20시간 캐시되어 재실행이 빠릅니다. (커밋 제외)

## 구조

```
index.html          화면 마크업
styles.css          다크 네이비 대시보드 스타일 (모바일 카드 / 데스크톱 표)
app.js              필터·정렬·가중치 재계산·상세 모달·CSV (외부 라이브러리 없음)
manifest.json       PWA 매니페스트
service-worker.js   앱 셸 + 데이터 오프라인 캐시
icons/              홈 화면 아이콘
data/quant_data.json  수집·계산 결과 (앱이 읽는 유일한 데이터)
scripts/collect.py    수집·지표 계산·백분위 점수 파이프라인
scripts/github-workflow-update-quant.yml  매 거래일 자동 갱신 워크플로 (.github/workflows/ 로 옮기면 동작)
```

## 배포

GitHub Pages(브랜치 `main`, 루트). `data/quant_data.json` 갱신 커밋만으로 사이트가 새 데이터를 읽습니다.
서비스 워커 캐시 버전을 올릴 때는 `service-worker.js` 의 `VERSION` 을 변경하세요.

### 자동 갱신 켜기

`scripts/github-workflow-update-quant.yml` 을 `.github/workflows/update-quant.yml` 로 옮겨 커밋하면
매 거래일 07:40 KST 에 데이터가 갱신됩니다. GitHub App 토큰에 `workflows` 권한이 없어 이 저장소에는
아직 등록되어 있지 않습니다. (웹 편집기에서 파일을 옮기거나, Actions 쓰기 권한을 준 토큰으로 푸시)

## 주의

표시되는 모든 수치는 정보 제공용이며 투자 권유가 아닙니다. 데이터 지연·누락이 있을 수 있고,
투자 판단과 책임은 이용자 본인에게 있습니다.
