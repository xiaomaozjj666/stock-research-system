# 投研系统 · Stock Research System

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-7-3178C6" alt="TypeScript" />
  <img src="https://img.shields.io/badge/React-19-61DAFB" alt="React 19" />
  <img src="https://img.shields.io/badge/Express-5-000000" alt="Express 5" />
  <img src="https://img.shields.io/badge/tests-4174%20cases-brightgreen" alt="4174 测试用例" />
  <a href="https://github.com/xiaomaozjj666/stock-research-system/actions/workflows/ci.yml"><img src="https://github.com/xiaomaozjj666/stock-research-system/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" />
</p>

> 面向 A 股的全栈投研平台：多专家协同研判、专业 K 线行情分析、量化回测与防过拟合评估、可插拔交易成本模型与风险归因、模拟盘研究闭环、自选股异动监控，以及对话式研究助手。「今日」页把每天要看的聚到一屏：自选股异动、关注股评分变化、最近一份研究简报。

## 最快上手

```bash
# 需 Node 24+（见 .nvmrc）
npm ci --legacy-peer-deps      # 安装依赖（首次）
cp .env.example server/.env    # 填 DEEPSEEK_API_KEY；缺省时只能用规则引擎的降级结论

# 方式一（推荐，Windows）：编译原生桌面程序（内置 WebView2，无双黑框、不依赖浏览器）
npm run build:desktop          # 自动执行生产构建并生成 desktop-app\Stock Research System.exe

# 方式二：开发模式（双进程热重载）
npm run dev                    # 前端 http://localhost:5173，后端 http://localhost:3001
```

依赖装好后也可直接双击 `desktop-app\Stock Research System.exe` 或 `启动系统.bat`（已编译桌面端且无参数时直接打开原生桌面端；传 `--dev` 或未编译时走双窗口开发脚本）。环境变量、生产构建与故障排查见 [快速开始](#快速开始) 与 [环境变量](#环境变量)。

![深度研究报告总览](docs/screenshots/report-overview.png)

## 系统架构

```mermaid
flowchart TB
    subgraph CLIENT["client/ · React 19 + Vite + ECharts"]
        K["K 线行情 · 报告 · 回测 · 模拟盘 · 对话 UI"]
    end
    subgraph SERVER["server/ · Express 5 + TypeScript"]
        SV["services/ 分析流水线"]
        EX["experts/ 多专家仲裁<br/>基本面 · 估值 · 风险 · 行业 · 资金流 · 题材 · 政策 · 解禁"]
        Q["quant/ 量化内核<br/>回测 · 因子 · 风险归因 · 模拟盘"]
        QA["quant/agents/ DataEngineer · BacktestAuditor · StrategyOptimizer"]
        LLM["llm/ 模型路由 · RAG · 知识图谱 · MCP"]
        DATA["data/ 证券主数据 · 审计日志 · 研究历史"]
    end
    CLIENT -->|"REST / SSE"| SV
    SV --> EX
    SV --> Q
    Q --> QA
    SV --> LLM
    LLM --> DATA
    Q --> DATA
    DATA -->|"公开行情/财务数据"| EXT["东方财富 / Tushare Pro / Baostock（Python sidecar）等数据源"]
```

## 目录

- [核心特性](#核心特性)
- [界面展示](#界面展示)
- [量化内核](#量化内核)
- [技术架构](#技术架构)
- [快速开始](#快速开始)
- [环境变量](#环境变量)
- [API 概览](#api-概览)
- [测试与质量](#测试与质量)

## 核心特性

**深度研究（多专家协同研判）**
输入 6 位 A 股代码，基本面、估值、风险、行业、资金流、题材、政策、解禁等多路专家独立研判，再经仲裁综合为一份结构化研究报告：核心摘要、财务分析、估值分析、专家观点、资金筹码、情景推演、综合评分、争议焦点、风险清单与跟踪指标，全程流式推送进度。同一股票再次分析时，报告头部会显示**「较上次分析」**的评级与评分变化（记忆反思闭环），让观点演化一目了然。

**健壮性与自我校准**：单个专家研判失败会自动降级剔除，不再拖垮整次分析，报告如实标注实际参与研判的专家数；分析中断后可携带 `resume` 从最后一个成功阶段续跑，跳过已完成的取数/专家/仲裁环节，不再重复支付已完成的 LLM 成本；历次评级会与其后的实际收益对账，统计评级命中率并注入仲裁提示（决策-结果闭环），让系统知道自己的判断历史上是否兑现。深度研究（研究助手里的多轮 Agent）同样按轮次落断点：SSE 断开后带 `runId` 重连会从下一轮继续，已完成子问题的检索与验证结果直接复用；`GET /api/research/deep/resumable` 可列出未完成的研究。

**专业 K 线行情分析**
蜡烛图（红涨绿跌）、MA5/10/20/60 均线、BOLL 布林通道、MACD、成交量、日/周/月周期切换、区间缩放、右侧价格轴与最新价标线、吸顶 OHLC 图例。

**量化回测与防过拟合评估**
可配置策略（均线交叉 / 动量 / 均值回归）回测引擎：**双层防前视**（K 线数据截止校验剔除区间外行 + **T+1 信号延迟成交**：信号日收盘生成、次一交易日开盘价成交）、**可插拔交易成本模型**（A 股真实费率：佣金万 2.5 双边 + 印花税万 5 仅卖出单边 + 最低佣金 5 元 + 二次方市场冲击）、**可插拔绩效分析器**（总收益 / 年化 / Sharpe / Sortino / 最大回撤 / 胜率 / 盈亏比，可自定义扩展）；并以 Deflated Sharpe Ratio（DSR）、CSCV 回测过拟合概率（PBO）、Walk-Forward 样本外检验扣除"多试取优"的搜索偏差。新闻情绪叠加在**撮合时**按「开盘前已知」取值：同日盘中才发布的新闻不进当日开盘建仓；引擎另提供「成交再延迟一根 bar」的执行延迟选项，用于识别依赖精确成交时日的脆弱策略。

**因子研究闭环（截面评估 · 因子实验室 · 组合回测）**
五族真实数据因子（量价 / 基本面 PIT / 事件：分红·回购·解禁·PEAD·龙虎榜 / 技术形态 / 两融）按日截面评估：Spearman IC + Newey-West HAC + Holm 多重检验 + 分层收益 + Walk-Forward 样本外稳定性。受限 DSL 因子实验室：白名单表达式（无 eval 无注入面）、批量假设验证共享面板、实验台账带 FDR 折扣（全历史试错的期望假阳性如实计入）。因子组合回测：top-N 等权周期调仓、A 股真实成本、**T+1 次日开盘撮合**（t 收盘决策、t+1 开盘成交，消除同 bar 决策-成交前视），候选宇宙等权为因子中性基准。

**多数据通道（免费为主，可选增强）**
东方财富免费接口族（行情/财务/事件/两融/盈利预测）为主通道；可选增强：Tushare Pro（退市股名单，**频控纪律缓存**：长缓存 + 失败回落陈旧 + 并发去重）与 Baostock Python sidecar（**指数历史成分**：hs300/zz500/sz50 任意日期快照，含其后退市的证券——幸存者偏差的正面修复，截面评估可直接用历史成分宇宙）。所有增强通道未配置时优雅跳过，绝不反向依赖。

**数据源 provider 注册表（接新源不改核心代码）**
行情 K 线默认走东方财富（`eastmoney`）。`server/src/quant/providers/` 提供最小注册表：实现 `DataProvider`（`id` / `capabilities` / `resolveSecid` / `fetchKline`，可选 `fetchQuote` / `fetchFinancial`）后调用 `registerProvider()` 即可接入；缓存、增量补尾、look-ahead 过滤、模拟降级仍由 `quant/dataProvider.ts` 统一负责，新源不必重复实现。`DATA_PROVIDERS`（逗号分隔、按顺序）只在**已注册**的 provider 中选择并排序，取第一个可用项；未知 id 记 warning 并忽略，全部条目都不可用时回落默认 `eastmoney`，未配置时行为与改造前完全一致（本轮不内置新数据源）。注意：宽基基准 secid（`BENCHMARK_SECID_BY_MARKET`）仍按东财编码传递，非东财源需自行映射；报价/财务通道暂未接入注册表，`fetchQuote` / `fetchFinancial` 为预留扩展点。

```ts
import { registerProvider, type DataProvider } from './quant/providers/index.js';

const myProvider: DataProvider = {
  id: 'my-vendor',
  capabilities: { kline: true, quote: false, financial: false },
  resolveSecid: (code) => `vendor.${code}`, // 代码 → 上游标识；实现须自带入参白名单
  fetchKline: async ({ secid, startDate, endDate, timeoutMs, signal }) => {
    // 成功返回 OHLCVData[]；网络/解析失败返回 null（交由上层降级）；区间内无数据返回 []
    ...
  },
};
registerProvider(myProvider); // DATA_PROVIDERS=my-vendor 即切换；默认仍是 eastmoney
```

**机构一致预期（快照语境）**
分析师覆盖机构数、评级分布、逐年度 EPS 预测与目标价区间、北向季度持股，注入八位专家研判语境并在报告页展示；明示快照口径、不参与历史回测（把今天的预期投影回过去即前视）。

**风险归因（风格因子暴露）**
对标 GS Quant RiskModel 的轻量版：规模 / 价值 / 动量 / 盈利 / 杠杆五风格因子暴露（z 分数）+ 系统风险 / 特异风险分解 + 因子解释占比，报告风险区可视化呈现。

**模拟盘研究闭环**
无实盘资金的验证闭环：策略信号 → 模拟下单 → 日终按收盘价撮合（遵循 A 股 T+1、涨跌停拒单、整手 100 股、佣金印花税）→ 记录每日净值 → 绩效统计（累计收益 / 最大回撤 / 年化夏普），全程合规审计留痕。

**自选股与异动监控**
自选股清单管理、批量含最新消息回测、异动预警监控（强烈看多 / 看空 / 高影响）。

**运行时设置（告警 Webhook 与研究历史容量）**
「设置」页可直接配置异动预警 Webhook（企业微信 / 飞书机器人、自建网关均可，支持发送测试推送验证链路）与研究历史保留条数，保存即生效、无需重启。设置页的优先级高于 `.env`，清空某项即回退到环境变量或默认值；Webhook 地址只以脱敏形式回显（地址里的 key/token 等同凭据）。

**研究历史（SQLite 持久层）**
每次分析完成自动入库（同代码去重 + 评分/评级时间线），可列表、回看完整报告与删除。历史已从「单 JSON 文件 + 100 条上限」迁移到 SQLite（Node 内置 `node:sqlite`，零新依赖），默认保留 2000 条（设置页可调，1–50000）；首次启动自动迁移旧 `history.json` 并留档。数据库损坏时改名 `.corrupt-<ts>` 后重建，留档失败则拒绝写入，绝不覆盖唯一副本。

**对话式研究助手**
自然语言提问，检索增强（RAG）取证、多空辩论、事实校验与幻觉防护、知识图谱上下文，SSE 流式返回，支持研究增强模式。

**多步研究 Agent 规划层**
把「研究问题 → 结构化研究报告」拆为 Planner / Retriever / Verifier / Synthesizer 四阶段编排：Planner 拆解子问题（P0/P1/P2 优先级 + 预期来源 + 成功判据）→ Retriever 按计划取证（每条证据强制携带来源与获取路径：轮次 / 查询词 / 适配器 / 降级链）→ Verifier 交叉验证（一致性判定 + 冲突按维度结构化留痕，未决冲突进报告局限性）→ Synthesizer 结论编排 + Markdown 渲染；引用不可幻觉，编造的证据 ID 一律剔除并回退到验证采信集合。P0 子问题不可被 replan 丢弃，四重终止条件（P0 全部达标 / 连续无新证据 / 达轮数上限 / 无待办任务）保证有限轮数内收敛，检索失败与证据不足一律如实进 `limitations` 而非静默。模块入口 `server/src/research-agent/`（公共 API 见 `index.ts`，设计详见 `DESIGN.md`，LLM 与检索适配器由调用方注入）：

```ts
const agent = new ResearchOrchestrator({ llm, adapters, onEvent });
const { report, reportMarkdown, events } = await agent.run('分析 XX 行业 2026 年竞争格局');
```

**港美股财务估值**
港美股基本面与估值数据（东方财富 datacenter 网关，免费无 token）。

**可分享的视图（URL 深链）**
顶部每个页签与 URL 锚点双向同步：`#/quant`、`#/watchlist` 等链接可直接打开对应视图、可收藏，浏览器前进/后退也跟随页签。**不引入路由库**——全站只有这一个状态需要同步，hash 又不会打到服务端，同一份静态部署即可分享某个视图。无法识别的锚点（旧版本遗留或手改）回落到默认页，而不是渲染一个什么都没有的界面。

**失败路径也如实呈现**
分析请求失败时展示可读的错误原因与「重试该股票」入口；若上游只是繁忙（LLM 闸门排队超时），服务端返回 `429 + Retry-After` 而非笼统的 500，客户端据此退避重试。模型若回了一个合法但**空的**结构化响应，系统会把失败原文与结构说明回灌重问一次，仍失败才降级到规则引擎并在报告里如实标注降级来源。

**可选的访问令牌（暴露到本机之外前必配）**
API 层默认**不鉴权**，与本机自用场景的既有行为一致。要把服务暴露到 localhost 之外（内网穿透 / 公网 / 团队共享）时，设 `API_AUTH_TOKEN=<随机长串>` 即可全量启用：客户端通过 `Authorization: Bearer <token>` 或 `x-api-token` 头传入。豁免范围刻意只有 `OPTIONS` 预检与 `/api/health`（容器/负载均衡探针不能要求令牌）。比较用恒定时间比较，401 响应不回显期望值。

**浏览器怎么填令牌**：启用后页面首次拿到 401 会在顶部弹出解锁条，把 `.env` 里同一个值粘进去即可，令牌存在本机 localStorage，之后自动随请求带上。流式分析/对话走 `?token=`——浏览器的 `EventSource` 不允许自定义请求头，这是平台限制；该参数在服务端日志与 telemetry 中会被抹成 `[redacted]`。未启用鉴权时解锁条完全不出现。

## 界面展示

|               深度研究报告（总览）                |    量化回测（600519 真实双线权益曲线与审计）     |
| :-----------------------------------------------: | :----------------------------------------------: |
| ![报告总览](docs/screenshots/report-overview.png) | ![量化回测](docs/screenshots/quant-backtest.png) |

|        K 线走势（蜡烛/均线/BOLL/MACD）        |   模拟盘（A 股规则撮合与 11 日净值曲线）   |
| :-------------------------------------------: | :----------------------------------------: |
| ![K线走势](docs/screenshots/report-kline.png) | ![模拟盘](docs/screenshots/shot-paper.png) |

|                五维评分与多空争议                |         财务图表（营收/利润/盈利能力）          |
| :----------------------------------------------: | :---------------------------------------------: |
| ![综合评分](docs/screenshots/report-scoring.png) | ![财务图表](docs/screenshots/report-charts.png) |

|      「今日」聚合页（异动 / 观点变化 / 简报）       |                自选股与异动监控                |
| :-------------------------------------------------: | :--------------------------------------------: |
| ![今日聚合页](docs/screenshots/today-dashboard.png) | ![自选股](docs/screenshots/shot-watchlist.png) |

|           对比分析（多股票横向对比）           |               对话式研究助手                |
| :--------------------------------------------: | :-----------------------------------------: |
| ![对比分析](docs/screenshots/shot-compare.png) | ![研究助手](docs/screenshots/shot-chat.png) |

|          研究历史（SQLite 记忆闭环）           |     运行时设置（Webhook 与 SQLite 历史容量）      |
| :--------------------------------------------: | :-----------------------------------------------: |
| ![研究历史](docs/screenshots/shot-history.png) | ![运行时设置](docs/screenshots/settings-page.png) |

> 以上截图可通过 `npx tsx scripts/capture-screenshots.mts` 基于生产构建自动刷新（真实执行 `600519` 量化回测与模拟盘撮合，使用隔离临时目录，不触碰真实 `server/data/`）。

## 量化内核

量化层对标 backtrader / qlib / GS Quant 三个高 star 开源引擎的架构提炼，落地以下设计；2026-12 起另对照 PrismQuant 等项目的预注册与证伪纪律，补充了防前视与可复核性设计（仅借思路，未复制代码）：

| 设计                 | 借鉴来源                            | 说明                                                                                                                                      |
| -------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Analyzer 绩效分析器  | backtrader                          | 统计 = 可插拔纯函数分析器集合，新增指标零引擎改动                                                                                         |
| RiskModel 风险归因   | gs-quant                            | 风格因子暴露 + 系统/特异风险分解（经验波动率常量版）                                                                                      |
| 可插拔成本模型       | backtrader / qlib / gs-quant        | `CostModel {openRate, closeRate, minCost, slippage, impactCost}`，A 股真实费率一键启用                                                    |
| T+1 信号延迟成交     | backtrader Market 单 / qlib shift=1 | 信号 T 日生成、T+1 开盘成交，杜绝收盘价即时成交的不可实现口径                                                                             |
| K 线数据截止校验     | TradingAgents                       | look-ahead 过滤：剔除回测区间外的未来/越界行，与 T+1 构成双层防前视防线                                                                   |
| 每日截面 IC 序列     | qlib calc_ic / ICIR                 | 因子按日截面 Spearman IC + ICIR（mean/std）加权，避免跨期秩混合扭曲                                                                       |
| 记忆反思闭环         | TradingAgents                       | 分析头部展示与上次分析的评级/评分变化（vs_previous），导出报告同样携带                                                                    |
| 单专家降级           | TradingAgents                       | 节点级 crash-safety：专家并行 + 有限重试 + allSettled，失败者剔除并披露，不再拖垮整次分析                                                 |
| 断点续跑             | TradingAgents                       | 按阶段落盘 checkpoint，中断后从最后成功阶段恢复，成功后自动清除，含 TTL 过期保护                                                          |
| 决策-结果闭环        | TradingAgents                       | 评级台账回填实际收益与相对沪深300超额，统计命中率并注入仲裁（从"观点漂移"到"观点兑现"）                                                   |
| 时间序列计量         | statsmodels（纯函数重实现）         | `quant/timeseries/`：ADF 单位根、GARCH(1,1)+EGARCH(1,1) 波动率、Engle-Granger 协整（价差半衰期）、ARIMA(p,d,0)、Kalman 时变对冲比率       |
| 执行延迟稳健性       | PrismQuant（判定门 d）              | `runBacktest` 的 `executionDelayBars`：成交再顺延一根 bar 重跑，识别依赖精确成交时日的脆弱策略（自主研究据此设「延迟一日」门禁）          |
| 跑赢基准与成本压力   | PrismQuant（判定门 a·b·f）          | 候选夏普须严格跑赢买入持有基准，且单边加计成本后仍跑赢（默认关闭，内置研究模板已启用）                                                    |
| 预注册与试验计数     | PrismQuant（预注册 / 试验计数）     | 自主研究把计划 SHA-256、数据指纹与区间、累计试验数写入台账；DSR 的搜索次数跨运行累加（台账容量内），可设累计预算上限                      |
| 未来扰动不变性测试   | PrismQuant / Freqtrade              | `quant/__tests__/lookaheadInvariance.test.ts`：把 t 之后的数据改成极端值或直接截断，断言 t 及之前的输出逐位不变，并含阳性对照             |
| 封存留出盲测         | QuantDinger                         | 自主研究支持 `holdout_ratio` / `holdout_bars`：开发筛选全程隔离留出段，仅对最终胜出者一次性盲测，落盘留出指纹并拦截重复窥视               |
| 块自助蒙特卡洛评级   | Politis & White MBB                 | `quant/monteCarlo.ts`：确定性 Mulberry32 + 移动块自助抽样输出收益/回撤分位数与 `A/B/C/D/F` 稳健性等级，接入 Tearsheet 与自主研究          |
| A 股真实成本与涨跌停 | 中国结算 / 交易所规则               | `CostModel.transferFeeRate` 双边 0.01‰ 过户费独立计收；整数分位精确四舍五入涨跌停（主板±10%/双创±20%/北交所±30%/ST±5%），回测与模拟盘共源 |

## 技术架构

```
client/          React + Vite + ECharts 前端
server/          Express API 服务
  ├── services/     分析流水线 + 多专家仲裁 + 历史记忆闭环
  │   ├── experts/    基本面 / 估值 / 风险 / 行业 / 资金流 / 题材 / 政策 / 解禁 / 仲裁
  │   ├── expertRunner.ts        多专家并行 + 有限重试 + 单专家降级
  │   ├── analysisCheckpoint.ts  按阶段落盘的断点续跑（TTL 过期保护）
  │   ├── outcomeTracker.ts      评级台账：实际收益回填 + 命中率统计
  │   └── improvementScheduler.ts 改进循环周期调度（默认 6 小时，env 可关）
  ├── quant/        回测引擎（Analyzer + CostModel + T+1）+ 因子分析（量价/基本面PIT/事件/形态/两融）+ 因子组合回测 + 风险归因 + 模拟盘 + 改进闭环
  │   ├── factorLedger.ts        因子实验台账：试过什么、结论如何（含判据输入留痕）
  │   ├── harnessPolicy.ts       可调采信判据（默认＝出厂值，改动有留痕、可回滚）
  │   ├── improvementLoop.ts     用历史台账回放候选判据，训练集挑、验证集判（McNemar）
  │   ├── improvementLedger.ts   改动台账：改了什么 / 凭什么改 / 改前改后指标 / 否掉了谁
  │   └── agents/     DataEngineer / BacktestAuditor / StrategyOptimizer
  ├── llm/          模型路由、成本治理、RAG、知识图谱、MCP 工具
  └── data/         证券主数据 / 模拟盘账户 / 审计日志 / 研究历史（本地缓存）
```

**技术栈**

- Monorepo（npm workspaces）：`server/`（Express 5 + TypeScript）+ `client/`（React 19 + Vite 8 + ECharts 6）
- 测试：Vitest（服务 / 量化 / 研究 Agent / 前端组件，4174 用例 / 306 个测试文件，行覆盖 94.70% / statements 92.66% / functions 94.50% / branches 84.46%）+ Playwright（E2E 25 用例）+ GitHub Actions CI（质量门禁 + 覆盖率阈值 + 体积预算 + E2E）

## 快速开始

```bash
npm ci --legacy-peer-deps
npm run dev           # 一条命令同时拉起前后端（scripts/dev.mjs，日志带 [server]/[client] 前缀，Ctrl+C 一并退出）
# 也可分开启动：
npm run dev:server    # 后端 → http://localhost:3001
npm run dev:client    # 前端 → http://localhost:5173
```

> 安装说明：`--legacy-peer-deps` 用于绕过 TypeScript 7 与 typescript-eslint 的 peer 依赖冲突；依赖构建脚本由根 `.npmrc` 的 `allow-scripts` 白名单最小放行（当前仅 `esbuild@0.28.1`；lockfile 里另一个带安装脚本的 `fsevents` 是 darwin-only，Linux/Windows 不安装），因此不再需要 `--dangerously-allow-all-scripts`（该参数会整体绕过白名单，让任意依赖脚本都执行）。

> 可选增强（Python 侧车）：Baostock 指数历史成分通道由 `server/scripts/baostock-sidecar.py` 提供，除标准库外**仅依赖 `baostock`**，需另行 `pip install baostock`；未安装时该增强通道优雅跳过，不影响其余功能。

> 可选增强（PDF 入库）：研报/财报/公告的 **PDF** 抽取依赖 `pdfjs-dist`（`server/src/quant/pdfExtract.ts` 用动态 import 加载，故未安装时不影响构建与其余功能），需另行 `npm i pdfjs-dist`；未安装时该入口会抛出明确错误并提示改用纯文本入口 `text`，**不会静默降级**。

生产构建与原生桌面应用（Windows，推荐）：

```bash
npm run build         # server + client，单端口同源托管
npm run build:desktop # 生成 desktop-app\Stock Research System.exe（可加 -- -DesktopShortcut 创建桌面快捷方式）
```

双击 `desktop-app\Stock Research System.exe` 即可像独立软件一样启动：自动以生产模式（`NODE_ENV=production`、工作目录固定为 `server/` 以正确加载 `server/.env`）在独立桌面端口 `13001` 单端口同源托管前后端，并通过系统内置 WebView2 渲染完整界面——不再弹出两个黑色命令行窗口、也不占用浏览器标签页；关闭窗口时通过 Windows Job Object 自动清理后台 Node 进程。更新源码后运行 `powershell -File scripts/build-desktop.ps1 -Rebuild` 重新构建即可。

传统脚本一键启动（Windows 开发模式 / 统一入口）：双击 `启动系统.bat`。如果本地已构建 `desktop-app\Stock Research System.exe` 且未传参数，脚本会直接启动原生桌面程序并退出；若未编译桌面端或传入参数（如 `启动系统.bat --dev`），脚本不做任何安装，先检查 Node 与 `node_modules`、以及 3001/5173 端口是否被占用，随后在 `server/`（`npx tsx watch src/index.ts`，端口 3001）与 `client/`（`npx vite`，端口 5173）各开一个命令行窗口，轮询 `http://localhost:3001/api/health` 等待后端就绪（最长 90 秒；`/api/health` 在行情源暂不可达时返回 503，脚本同样视为已就绪并在页面显示降级提示），随后轮询前端端口并自动打开浏览器。后端未就绪时会明确打印「启动未完成」并以退出码 1 结束，不会把失败伪装成成功。因此**首次开发模式使用仍需先执行上面的 `npm install`**，否则 `npx tsx` / `npx vite` 会因依赖缺失而失败。

> 局域网访问：前端默认只监听回环地址。确需让同网段设备访问时，先设置 `API_AUTH_TOKEN`（否则写接口裸露），再把 `client/` 的启动命令改为 `npx vite --host`；后端默认也只绑 `127.0.0.1`，需要同时设置 `HOST=0.0.0.0`。

## 环境变量

环境变量样例见仓库根目录 `.env.example`（按用途分组、每个变量都注明作用、是否必需与默认值）。启用方式：

```bash
cp .env.example server/.env      # Git Bash / macOS / Linux
copy .env.example server\.env    # Windows cmd
```

- **必需项只有 `DEEPSEEK_API_KEY`**（且是"不设置即降级"而非"不设置就启动失败"）：未设置时 `isLLMAvailable()` 为 false，8 位专家的 LLM 研判自动降级为规则引擎、对话走降级应答，其余功能不受影响。
- 其余变量全部可选，都有代码内默认值；不配置的效果是按默认值运行，或对应增强通道优雅跳过（Tushare Pro 退市股名单、Baostock 指数历史成分、外部 MCP 服务器等）。
- ⚠️ **注意 dotenv 的查找路径**：`server/src/index.ts:5` 用 `import 'dotenv/config'`，dotenv 按**进程工作目录**（`process.cwd()`）查找 `.env`，而不是按文件位置。所以必须让工作目录是 `server/`——`cd server && npm run dev`、`cd server && node dist/index.js` 都能读到 `server/.env`；而在仓库根目录直接 `node server/dist/index.js`（如 Playwright 的 `webServer` 配置）时，dotenv 会去找**仓库根目录**的 `.env`，`server/.env` 不会被加载，所有变量都会退回默认值。

### 异动预警外部推送（企业微信 / 飞书机器人）

自选股异动此前只能打开页面看 `/api/watchlist/alerts` 的「最近一次快照」。配置 `ALERT_WEBHOOK_URL` 后，手动监控（`POST /api/watchlist/monitor`）与自治循环检出 `strong-bull` / `strong-bear` / `high-impact` 时，会把**同一条快照** POST 到该地址。留空 = 关闭（默认），行为与之前完全一致。

```bash
# 企业微信群机器人 / 飞书自定义机器人的 Webhook 地址（示例，key 换成自己的）
ALERT_WEBHOOK_URL=https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxxxxxx
# 可选：默认 3000ms，夹紧到 [500, 10000]
ALERT_WEBHOOK_TIMEOUT_MS=3000
```

- 只接受 `http/https`；非法 URL 只记一次 warning 后禁用（不会每轮巡检重复尝试）。
- 无预警的轮次不推送；网络失败 / 超时 / 非 2xx 只记 warning，**不阻塞监控响应、不改变其返回**。
- 请求体是通用事件 JSON（`requested` / `skipped` 只在清单超过单次上限、真的发生裁剪时出现）：

```json
{
  "event": "watchlist.alerts",
  "source": "monitor",
  "generatedAt": "2026-11-26T10:00:00.000Z",
  "monitored": 20,
  "alerts": [
    {
      "code": "600519",
      "name": "贵州茅台",
      "level": "strong-bull",
      "polarity": 0.82,
      "weightedImpact": 0.4,
      "detail": "贵州茅台 新闻姿态强烈看多（polarity=0.82）"
    }
  ],
  "requested": 25,
  "skipped": 5
}
```

> 企业微信与飞书的自定义机器人要求各自的消息封装（企业微信 `msgtype`、飞书 `msg_type`），本服务发送的是统一事件 JSON，不绑定厂商格式。若要让机器人直接显示消息，可在两者之间加一层转发（n8n / Serverless 函数等）把 `alerts` 拼成文本再按厂商格式发送；自建网关或支持通用 JSON 的自动化平台可直接接收。URL 里的 `key` / `token` 等同凭据，请勿提交到版本库；服务端日志不会打印完整 URL。

也可以在网页「设置」页直接填写地址并点「发送测试推送」验证链路（无需改 `.env` 或重启）。设置页的配置写入 `server/data/settings.json`，优先级高于环境变量；清空即回退到这里配置的 `ALERT_WEBHOOK_URL`。

## API 概览

| 分类      | 接口                                                                                                                                                                      | 说明                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 分析      | `POST /api/analyze`                                                                                                                                                       | 6 位 A 股代码多专家研判（含风险归因 + 历史对比）；body 传 `resume: true` 可从上次中断处续跑    |
|           | `GET /api/analyze/stream`                                                                                                                                                 | SSE 流式分析（逐阶段推送进度）；`?resume=1` 续跑                                               |
|           | `POST /api/compare`                                                                                                                                                       | 2-3 只股票横向对比                                                                             |
|           | `GET /api/stocks`、`GET /api/stocks/search`                                                                                                                               | 股票列表 / 搜索                                                                                |
| 历史      | `GET /api/history`、`GET /api/history/:id`、`DELETE /api/history/:id`                                                                                                     | 研究历史列表 / 详情 / 删除（SQLite 持久化，同代码去重，默认容量 2000）                         |
| 量化      | `POST /api/quant/analyze`                                                                                                                                                 | 量化研究（回测 + 数据质量 + 审计 + 优化 + 摘要）                                               |
|           | `GET /api/quant/health`                                                                                                                                                   | 上游预检：行情源 / LLM / 本地缓存（源不可达且无缓存时评估直接 503，不再干等到超时）            |
|           | `POST /api/quant/factor/cross-section`                                                                                                                                    | 截面因子评估：量价/基本面/事件因子逐日截面 IC + Newey-West + 分层收益 + OOS                    |
|           | `POST /api/quant/factor/expression`                                                                                                                                       | 因子假设实验室：受限 DSL 表达式（白名单解析，**不执行模型生成的代码**）→ 评估 → 台账           |
|           | `POST /api/quant/factor/evaluate`                                                                                                                                         | 单因子评估 tear sheet：IC 显著性 + 分层回测 + 换手率 + alpha/beta（方法学对齐 alphalens/qlib） |
|           | `GET/POST /api/quant/factor/experiments`                                                                                                                                  | 因子实验台账：试过什么、IC/显著性/样本外是否稳定、是否采信                                     |
|           | `POST /api/quant/factor/composite`、`POST /api/quant/factor/composite/batch`                                                                                              | 多因子加权组合 alpha（单只/批量，时间序列 IC 口径，只算方向性信号不跑回测）                    |
|           | `POST /api/quant/factor/expression/batch`                                                                                                                                 | 批量假设验证：一次评估多组 DSL 表达式因子                                                      |
|           | `GET /api/quant/universe/boards`                                                                                                                                          | 东财行业板块列表（截面 universe 下拉用，低频 TTL 缓存）                                        |
|           | `GET /api/quant/research-memory/:code`                                                                                                                                    | 研究记忆：同股票历史结论 + 已验证因子作为先验                                                  |
|           | `POST /api/quant/screener/run`、`GET /api/quant/screener/latest`                                                                                                          | 全市场初筛雷达：形态触发（海龟/均线上穿/涨停）+ RPS 分位扫全市场，结果落盘                     |
|           | `POST /api/quant/timeseries/analyze`                                                                                                                                      | 时间序列计量：`test=adf/garch/coint/arima/kalman-beta`（协整与时变对冲需传 `code2`）           |
|           | `POST /api/quant/valuation/model`                                                                                                                                         | 估值建模：两阶段 EPS 贴现（内在价值+敏感性矩阵）+ 可比公司表，假设可缺省自动推导               |
|           | `GET /api/quant/announcements`                                                                                                                                            | 公司公告：标题一览 + 指定篇目全文（`artCode` 参数），进研究语境与 Chat 工具                    |
|           | `GET /api/quant/digests`、`POST /api/quant/digests/run`                                                                                                                   | 研究简报：初筛状态 + 实验台账概览 + 增量说明；定时生成由 `QUANT_DIGEST_INTERVAL_HOURS` 控制    |
|           | `POST /api/backtest/evaluate`                                                                                                                                             | 受控评估：新闻叠加 vs 基线（DSR / Bootstrap CI）                                               |
|           | `GET /api/quant/autoresearch/template`、`POST /parse`、`POST /run`、`GET /ledger`                                                                                         | 声明式 `program.md` 自主研究循环：Walk-Forward / DSR / CSCV 门禁 + keep/discard + 双格式台账   |
|           | `POST /api/quant/news/ingest-channel`                                                                                                                                     | 结构化外部金融渠道接入（雪球 / 公告 / 研报等）：去重 + 渠道与互动度加权衰减 + 情绪聚合         |
| 模拟盘    | `GET /api/paper/portfolio`                                                                                                                                                | 账户：现金 / 持仓 / 订单 / 每日净值                                                            |
|           | `POST /api/paper/order`                                                                                                                                                   | 模拟下单（市价/限价，A 股规则撮合）                                                            |
|           | `POST /api/paper/settle`                                                                                                                                                  | 日终结算：按收盘价撮合挂单 + 记录当日净值                                                      |
|           | `GET /api/paper/stats`                                                                                                                                                    | 累计收益 / 最大回撤 / 年化夏普                                                                 |
| 审计      | `GET /api/audit`                                                                                                                                                          | 合规审计查询（类别 / 风险等级 / 时间 / 会话过滤）                                              |
| 港美股    | `GET /api/intl/fundamentals?code=&market=`、`GET /api/intl/klines`                                                                                                        | 港美股财务估值 + 日 K 线（与 A 股同一东财 K 线通道，secid 映射 116.x/107.x）                   |
| 对话      | `POST /api/chat`、`GET /api/chat/stream`、`POST /api/chat/history/clear`                                                                                                  | 自然语言研究助手（SSE 流式）/ 清空会话历史                                                     |
| 自选股    | `GET/POST/DELETE /api/watchlist`（`DELETE /api/watchlist/:code` 删单只）、`GET /api/watchlist/alerts`、`POST /api/watchlist/news-backtest`、`POST /api/watchlist/monitor` | 清单管理 / 异动告警快照 / 批量新闻回测 / 异动监控                                              |
| 自治循环  | `POST /api/autonomous/start`、`/stop`、`GET /api/autonomous/status`                                                                                                       | 主动监控自治循环                                                                               |
| 设置      | `GET/PUT /api/settings`、`POST /api/settings/alert-webhook/test`                                                                                                          | 运行时配置（Webhook 脱敏回显 / 历史容量，保存即生效）与测试推送                                |
| 改进闭环  | `GET /api/improvement/status`、`POST /api/improvement/run`（`dryRun` 演练）、`GET /api/improvement/history`                                                               | 用历史实验回放调采信判据：保留/回滚都有留痕，可复核                                            |
| 改进调度  | `POST /api/improvement/scheduler/start`（`intervalHours`）、`/stop`                                                                                                       | 无人值守开关；启动时默认按 `IMPROVEMENT_INTERVAL_HOURS` 自动开启                               |
| 文档 RAG  | `POST /api/ingest`、`GET /api/documents`                                                                                                                                  | 研报/财报/公告 PDF/文本入库 + 洞察抽取                                                         |
| 模型/成本 | `GET /api/models`、`GET /api/cost`、`POST /api/cost/reset`                                                                                                                | 多模型路由 / 成本治理                                                                          |
| 集成投票  | `POST /api/llm/ensemble`、`GET/POST /api/llm/calibration`                                                                                                                 | 多模型加权投票（默认单模型=关闭，`LLM_ENSEMBLE_SIZE>1` 启用）/ 命中率校准                      |
| 技能路由  | `GET /api/llm/skills?message=`                                                                                                                                            | 确定性规则表：判定该走哪个专用技能（因子/回测/对比/新闻/自选/通用）                            |
| 其他      | `GET /api/health`                                                                                                                                                         | 健康检查（外部 API 可达性 + 缓存目录）                                                         |
|           | `GET /api/metrics`                                                                                                                                                        | Prometheus 指标导出                                                                            |
|           | `GET /api/openapi.json`                                                                                                                                                   | OpenAPI 3.1 机器可读契约（**全部** 64 条路由，由测试与应用实际路由表双向校验，不会漏）         |

## MCP（供 Cursor / Claude Code / Cline）

把量化研究能力暴露为 MCP 工具（薄适配器，转发本地 API，需先启动系统）：

```bash
npm run mcp:serve     # stdio JSON-RPC 2.0
```

客户端配置示例（以 Claude Code 为例）：

```json
{
  "mcpServers": {
    "stock-research": {
      "command": "npx",
      "args": ["tsx", "server/src/mcp/cli.ts"],
      "env": { "MCP_API_BASE": "http://127.0.0.1:3001" }
    }
  }
}
```

可用工具：`quant_health`（上游预检）、`quant_universe_boards`（板块列表）、
`quant_cross_section`（截面因子评估）、`quant_factor_expression`（因子假设实验室）、
`quant_factor_expression_batch`（批量因子假设验证，≤50 条共享同一面板）、
`quant_factor_experiments`（实验台账查询）、`quant_screener_run` / `quant_screener_latest`
（全市场初筛）、`quant_timeseries_analyze`（ADF/GARCH/协整/ARIMA/Kalman 时间序列计量）、
`quant_improvement_status` / `quant_improvement_run` / `quant_improvement_history`（改进闭环）。
同一套量化能力也已接入站内 Chat Agent（function-calling）：对话中可直接触发初筛结果
查询、实验台账概览、时序计量、最近公告原文、估值建模与研究简报列表。

## 测试与质量

```bash
npm test              # Vitest 全量单测（4174 用例 / 306 个测试文件：服务 / 量化 / 研究 Agent / 前端组件）
npm run test:e2e      # Playwright 端到端（25 用例，真实浏览器 + 隔离数据）
npm run lint          # 代码检查：ESLint（JS/风格，忽略 *.ts/*.tsx）+ oxlint（server/src、client/src、e2e）
npm run format:check  # Prettier 格式检查
npm run typecheck     # 双端类型检查（与 CI 一致）
npm run test:coverage # 全量单测 + 覆盖率阈值（与 CI 一致）
npm run size:budget   # 打包体积预算（按 chunk 核对，超预算即失败）
```

- **CI 门禁**（GitHub Actions）：依赖审计 / lint / 格式 / 双端类型检查 / 双端 build /
  打包体积预算 / 全量测试 + 覆盖率阈值（lines ≥ 92% / statements ≥ 91% / functions ≥ 93% / branches ≥ 83%）/ Playwright E2E（`--retries=1`）。
- **覆盖率统计口径**：`server/src/routes/**` **已纳入**分母（2026-09-28 起）。此前整目录被排除，等于体量最大的业务逻辑文件（`routes/quant.ts`，时为 2100+ 行，现已拆分为 quantCore/quantCrossSection/quantOps）不构成任何门禁；纳入后仅下降约 1.3 个点且四项阈值仍全部通过。当前基线 lines 94.70% / statements 92.66% / functions 94.50% / branches 84.46%。仍然排除的只有 `index.ts`（入口组装）、`middleware.ts`（中间件）与真实网络/子进程模块。
- **打包体积预算**（`client/scripts/check-bundle-size.mjs`）：逐 chunk 核对上限，echarts 606 kB 这类大头不再顶着 1000 kB 的 warning 阈值"静默增长"——warning 不会 fail，预算会。除总量（当前合计 1232.87 kB / 预算 1300 kB）外还单独卡**首屏入口体积**（index.html 直接引用的 JS/CSS，当前 426.17 kB / 预算 500 kB）：echarts 是懒加载块，不进首屏；只看总量会掩盖"入口被报告组件撑大"的问题（报告组件已拆为独立 `report` chunk，入口 108.88 → 41.10 kB）。本轮无损削减包括：图例改用 `LegendPlain`（-5.74 kB）、雷达图改轻量 SVG（-11.85 kB）、删除 7 组零引用的历史样式（-1.62 kB）、历史页 CSS 改路由级按需加载（index.css 100.78 → 96.96 kB，首屏 -3.8 kB）；总量剩余约 67 kB、首屏剩余约 74 kB。下限由 ECharts + React 固定底噪（约 825 kB）决定，再往下只能删图表或缩放交互。
- **受控评估**：`compareBacktests` 输出 DSR（扣除搜索偏差）与 Bootstrap 置信区间；`quant/cscv.ts` 以组合对称交叉验证计算过拟合概率（PBO）；`walkForward.ts` 以 OOS 夏普 < 70% × IS 夏普判定过拟合。
- **改进闭环（RSI）**：`quant/improvementLoop.ts` 用历史实验台账**回放**候选采信判据——较早 70% 挑候选、较新 30% 做决策，且必须同时满足三条才落盘：验证集上**决策准确率**（采信了扛住样本外的因子、剔除了没扛住的，两者都算对）更高、样本外稳定的**绝对条数不减**、配对差异通过 **McNemar 精确检验**（双侧 p < 0.05）。每次改动连同改前改后指标、检验统计量（不一致对 b/c 与 p 值）、依据与试过的候选记入 `quant/improvementLedger.ts`；`/api/improvement/status|run|history` 可查、可演练（`dryRun` 不落盘）、可回滚（删除策略文件即回到出厂判据）。判据本身由 `quant/harnessPolicy.ts` 持有，默认值与改造前逐字一致。
- **无人值守**：`services/improvementScheduler.ts` 按期自动跑一轮（`IMPROVEMENT_INTERVAL_HOURS` 控制，默认 6 小时，0 = 关闭；首次延迟 10 分钟避开启动预热），单轮失败指数退避、连续失败自动停止并记日志；也可由 `/api/improvement/scheduler/start|stop` 运行期开关，或经 MCP 的 `quant_improvement_run` 手动触发。**证据不足（可回放 < 60 条或验证集 < 20 条）时循环不动并说明还差多少**——判据会被自动改写，样本不够时"不动"才是正确答案。
- **合规审计**：金融监管 8 号文留痕 + 运行时熔断 + `/api/audit` 查询。
- **全链路追踪**：`X-Trace-Id` + 模型调用 span / 成本。

---

> 风险提示：本项目为学术投研模拟工具，所有分析依托公开市场数据，推演假设均标注不确定性，不构成任何投资建议。
