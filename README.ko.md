<!-- readme-header:start -->

<p align="center">
  <img src="./docs/assets/opentrading-logo.png" width="160" alt="OpenTrading">
</p>

<h1 align="center">OpenTrading</h1>

<p align="center">
  <strong>시세 차트, Pine 과거 데이터 시뮬레이션, 시장 모니터링 도구입니다.</strong>
</p>

<p align="center">
  <a href="./README.md">中文</a> · <a href="./README.en.md">English</a> · <a href="./README.ja.md">日本語</a> · <strong>한국어</strong> | <a href="./docs/README.md">문서</a> | <a href="./CONTRIBUTING.md">기여</a> | <a href="https://github.com/CheshireMew/OpenTrading/issues">피드백</a>
</p>

<p align="center">
  <a href="https://x.com/0xCheshire" title="X"><img src="https://img.shields.io/badge/X-%400xCheshire-000000?logo=x&amp;logoColor=white" alt="X：@0xCheshire"></a>
  <a href="https://t.me/CheshireBTC" title="Telegram"><img src="https://img.shields.io/badge/Telegram-CheshireBTC-26A5E4?logo=telegram&amp;logoColor=white" alt="Telegram：CheshireBTC"></a>
  <a href="https://blog.blacknico.com/" title="Blog"><img src="https://img.shields.io/badge/Blog-blog.blacknico.com-2E7D32?logo=rss&amp;logoColor=white" alt="블로그：blog.blacknico.com"></a>
  <a href="https://blacknico.com/" title="Homepage"><img src="https://img.shields.io/badge/Home-blacknico.com-1F6FEB?logo=googlechrome&amp;logoColor=white" alt="홈페이지：blacknico.com"></a>
</p>

<p align="center">
  <a href="https://github.com/CheshireMew/OpenTrading/stargazers"><img src="https://img.shields.io/github/stars/CheshireMew/OpenTrading?style=flat" alt="GitHub Stars"></a>
  <a href="https://github.com/CheshireMew/OpenTrading/forks"><img src="https://img.shields.io/github/forks/CheshireMew/OpenTrading?style=flat" alt="GitHub Forks"></a>
  <a href="https://github.com/CheshireMew/OpenTrading/blob/main/LICENSE"><img src="https://img.shields.io/github/license/CheshireMew/OpenTrading?style=flat" alt="Repository License"></a>
</p>

<!-- readme-header:end -->

첫 화면에서 거래쌍과 시간 간격을 선택하고 지표나 Pine 스크립트를 추가할 수 있습니다. 자산 비교, 적립식 투자 시뮬레이션, 전략 결과 검토도 지원합니다. 시세는 주로 암호화폐를 다룹니다.

## 기능

| 용도 | 지원 기능 |
| --- | --- |
| [차트 보기](docs/CHART_WORKSPACE.md) | 차트 1개, 2개 또는 4개 보기, 관심 목록, 그리기, 기술 지표, Pine 편집기와 전략 테스터 |
| [시장 관찰](docs/DATA_SOURCES.md) | 시장 신호, Binance 선물 시장, Web3 순위와 거래소 지원 [주식 관련 상품](docs/EQUITY_CATALOG.md) |
| 투자 도구 | 자산 비교, 적립식 투자 시뮬레이션, 비트코인 반감기 주기 관찰 |
| [과거 데이터 시뮬레이션](docs/CHART_WORKSPACE.md#策略测试器) | Pine 스크립트 전략 테스트, 수익 곡선, 거래 내역 |
| [달러 유동성](docs/MARKET_DATA.md) | 달러 유동성 대시보드와 명령줄을 통한 여러 자산의 일봉 및 거시경제 시계열 조회 |

## 설치와 실행

현재 검증한 플랫폼은 **Windows**입니다. Git, Python **3.12.x**, Node.js **22.12.0 이상**과 npm이 필요합니다. 프로젝트를 저장할 디렉터리에서 PowerShell을 여세요.

```powershell
git clone https://github.com/CheshireMew/OpenTrading.git
cd OpenTrading
py -3.12 -m venv venv
.\venv\Scripts\python.exe -m pip install --require-hashes -r requirements.lock
npm --prefix frontend ci
Copy-Item .env.example .env
```

`.env`에 데이터베이스 주소를 입력합니다. 처음 로컬에서 사용할 때는 SQLite를 선택해도 됩니다.

```dotenv
DATABASE_URL=sqlite:///./.opentrading_runtime/opentrading.db
```

다음 명령으로 실행합니다.

```powershell
.\dev_start.bat
```

실행 프로그램이 데이터베이스를 준비하고 API, 백그라운드 작업, 프런트엔드를 시작합니다. 서비스 준비 메시지가 나오면 **[http://127.0.0.1:4173](http://127.0.0.1:4173)**을 여세요. 첫 화면에 차트 작업 공간이 표시됩니다. `Q` 또는 `Ctrl+C`로 서비스를 중지합니다.

캐시는 용량 제한이 있는 프로세스 메모리를 사용합니다. 모델 API 키는 선택 사항입니다. PostgreSQL, 수동 실행, 로그 위치와 문제 해결은 [실행 가이드](docs/GETTING_STARTED.md)를 참조하세요.

## 자주 쓰는 경로

| 기능 | 주소 또는 문서 |
| --- | --- |
| 차트 작업 공간 | `/` · [사용법과 Pine 호환 범위](docs/CHART_WORKSPACE.md) |
| 외부 에이전트 및 스크립트 | [ot 명령, 차트 페어링과 복합 조건 검색](docs/OT_CLI.md) |
| 데이터 상태 | `/system/data-health` |
| API 문서 | [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs) |

프로젝트 루트의 PowerShell에서 시세를 조회하고 데이터를 확인하거나 외부 에이전트가 호출할 수 있는 명령을 살펴보세요.

```powershell
.\ot.cmd capabilities
.\ot.cmd market search BTC
.\ot.cmd market sync BTCUSDT --tf 5m --dry-run
.\venv\Scripts\python.exe -m scripts.research_cli --help
.\venv\Scripts\python.exe -m scripts.research_cli asset BTC/USDT --timeframe 1h
```

CLI는 구조화된 JSON을 반환합니다. 시세 조회와 지표 계산에는 브라우저 연결이 필요 없습니다. 현재 페이지를 읽거나 바꾸려면 사용자가 직접 [차트를 페어링](docs/OT_CLI.md#连接自己的图表)해야 합니다. 전략 실행에는 기존 Pine 엔진을 사용하고 개인 연구 스크립트는 `research/`에 둡니다. 기존 [연구 절차](docs/RESEARCH_WORKFLOWS.md)도 계속 사용할 수 있습니다.

## 데이터와 백테스트의 한계

OpenTrading은 연구와 시뮬레이션용입니다. 거래 계좌에 연결해 주문하지 않습니다. PineTS 호환 엔진으로 Pine v5/v6의 일부 기능을 지원하며, 과거 OHLC 시뮬레이션 결과는 TradingView 공식 결과와 다를 수 있습니다.

비트코인 초기 시계열에는 합성 데이터와 대용 데이터가 포함됩니다. 출처와 기간별 구분은 [data/README.md](data/README.md)에 있습니다. 외부 시세에 누락이나 지연이 있을 수 있으며 과거 결과와 모델 분석은 미래 수익을 보장하지 않습니다.

## 개발과 문서

프런트엔드는 Vue 3, TypeScript, Vite를, 백엔드는 FastAPI, SQLAlchemy와 별도 백그라운드 프로세스를 사용합니다. 개발 명령과 커밋 규칙은 [기여 가이드](CONTRIBUTING.md), 기능과 구조 설명은 [문서 목록](docs/README.md)을 참조하세요.

## 라이선스와 감사의 글

자체 작성 코드에는 [AGPL-3.0-or-later](LICENSE)가 적용됩니다. 자세한 범위는 [LICENSING.md](LICENSING.md)에 있습니다. 제3자 의존성과 금융 데이터는 각각의 라이선스 및 이용 조건을 따릅니다. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)를 참조하세요.

차트 작업 공간은 [LuxAlgo Vela](https://luxalgo.com/vela), Vela-pinets와 [PineTS](https://github.com/alaa-eddine/PineTS)를 사용합니다.
