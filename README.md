# 售后智能体 demo · 使用与设计说明

这是一个可本地运行的电商售后「退赔判定与风控」工作流 demo。

![客服工作台](docs/dashboard.png)

![工作流调试台](docs/workflow.png)

![订单详情页](docs/order_detail.png)

这个 demo 的输入是一份较复杂的售后日志（订单、历史对话、商家配置、商品信息、用户画像、凭证与风控信号），工作流输出可解释的判定结论、工具调用轨迹、工单/订单状态和审计日志。

### 赛题验收数据与规则（v4.0）

已接入 GitHub `feat/mock-test-data` 的 30 笔多状态订单、9 个 SKU、7 个买家画像，并按《淘宝售后规则与订单数据项》实现 R-01～R-10：

- 签收次日 00:00 + 168 小时截止点；
- 零食/贴身用品/数码配件的完好、密封、激活边界；
- 180 天质保换新；
- 满减算法 A：整数分、订单行固定分摊、逐件 `unit_allocations`、降档重算、连续退款已结算基数、负差额转人工；
- 赠品未退扣减、失去条件包邮扣原发运费；
- R-08 零食 20 元 / 数码 10 元仅退款复核线；
- R-09 历史信号（退货率严格 >40%、仅退款 ≥2、调包/风险名单）；
- R-10 自动打款上限 200 元。

界面左侧筛选「赛题验收」即可选择 `ORD-*` 订单；用户模拟器内置 9 个赛题一键演示场景。评审视图新增「赛题规则」页签，展示三层架构、R-01～R-10 和 5 组验收样例。算法 A 的关键金额：ORD-406 个人 ¥15.00 / 商家责 ¥42.86、ORD-407 ¥71.43、ORD-408 ¥19.00、ORD-409 ¥109.00、ORD-902 ¥160.00、ORD-903 −¥15.25 转人工。

## 快速启动

要求：Python 3.10+，无需安装第三方依赖。

```bash
cd 售后智能体demo
./run.sh
# 本机访问 http://127.0.0.1:8000
# 同一局域网其他成员访问：http://<本机局域网IP>:8000
```

`run.sh` 默认绑定 `0.0.0.0`，方便多人联调；只在本机使用时可以运行 `python3 app.py --host 127.0.0.1`。

默认是**离线规则模式**：未配置 API Key 或模型相关节点失败时，自动使用内置规则抽取、规则候选和模板回复，保证现场演示不中断。

接入真实模型：

```bash
export OPENAI_API_KEY='你的 API Key'
export OPENAI_BASE_URL='https://sub.anzhiyu.com/v1'
export OPENAI_MODEL='deepseek-v4.1-flash'
# 可选：默认使用 OPENAI_MODEL 做图片/视频帧理解；如需独立视觉模型可覆盖
# export VISION_MODEL='你的视觉模型名'
# export VISION_BASE_URL='视觉模型的 OpenAI 兼容地址'
# export VISION_API_KEY='视觉模型的 Key'
python3 app.py
```

也可以用 `./run.sh`（会加载同目录 `.env`，不存在则使用环境变量）。`OPENAI_API_KEY` 不会写入代码、数据库或日志。

先做一次最小连通测试（不经过界面）：

```bash
export OPENAI_API_KEY='你的 API Key'
python3 app.py --test-api
```

## 目录

```text
售后智能体demo/
├── app.py                    # HTTP 服务 + 工作流引擎 + 工具层 + SQLite
├── mock_data.py              # feat/mock-test-data v4.0 数据适配层
├── prompts.py                # 智能体提示词集中管理
├── risk_engine.py            # 独立风控引擎（用户分层/额度/注入防护）
├── evaluate.py               # 批量评测脚本
├── REQUIREMENTS.md           # 需求清单与完成状态
├── TODO.md                   # 实时进展与待办清单
├── SHOP_RULES.md             # 店铺售后与风控规则（演示版）
├── DEMO_SCRIPT.md            # 现场演示脚本
├── run.sh                    # 启动脚本
├── .env.example              # 环境变量示例
├── static/                   # 单页演示界面
├── data/mock/                # 30 笔赛题验收订单 / 9 SKU / 7 买家
├── data/sample_inputs/       # 复杂日志示例
└── tests/                    # 规则与状态写入单测
```

## 工作流

工作流显式拆成多种节点，代码中的 `WORKFLOW_NODES` 与 `result.workflow` 会返回每个节点的类型和状态：

```text
复杂售后日志
  │
  ├─ ① 日志归一化 [code]
  ├─ ② 多模态判断 [if/else]：检测图片/视频；需要时调用 VISION_MODEL
  │      先做多模态理解，把摘要交给主判别 LLM
  ├─ ③ 事实抽取 [LLM]：抽取意图、订单号、商品状态、凭证描述
  ├─ ④ 订单/物流核查 [Tool]：query_order / query_logistics / check_item_category
  ├─ ⑤ 知识检索 [Tool]：平台规则 + 商家 QA + 行业知识
  ├─ ⑥ 规则候选/异常分支 [code]：R01–R10 / EX-*，同时生成硬约束
  ├─ ⑦ 工具重试/信息补齐 [loop]：异常重试、追问、转人工
  ├─ ⑧ 判别 LLM [LLM]：system prompt 放判定逻辑与知识，user prompt 放当前 case
  ├─ ⑨ 回复生成 [LLM]：引用用户当前消息、快速招呼、去重、安全自检
  ├─ ⑩ 状态写入 [Tool]：create_ticket / approve_refund_simulation / escalate_to_human
  └─ ⑪ 审计留痕 [code]：orders / tickets / audit_logs
```

### 三类判定依据

1. **平台规则**：`DEFAULT_KNOWLEDGE["platform_rules"]`，例如七天无理由、质量问题举证、价保、授权额度。
2. **商家配置**：`merchant_config` 中的额度/时限，以及 `merchant_config.qa` 或 `knowledge_base.merchant_qa` 的商家 QA。
3. **行业知识**：`DEFAULT_KNOWLEDGE["industry_knowledge"]`，从多个案例沉淀的 AI 假图、调包退货、阶梯挽单等经验，只作为辅助，不替代平台规则。

判别 LLM 的系统提示词会完整拼接上述三类依据与硬约束；用户提示词只包含当前 case、工具结果和规则候选。回复生成单独使用一个 LLM 节点，并有代码侧自验证。

### 提示词位置

所有提示词集中在 [prompts.py](prompts.py)：事实抽取、判别 LLM、回复生成、多模态理解、用户模拟器。页面右上角「查看提示词」可直接查看，接口为 `GET /api/prompts`。

### 用户体验与安全

- 进线先返回 `greeting` 和 `quick_ack`，界面立即展示“已收到，正在核实”，减少等待感。
- 用户发送后不设固定等待，立即开始处理；思考期间收到的新消息不会显示“打断”，而是合并到下一轮处理，过期结果不写入正式状态。
- 回复对象带 `reply_to`，界面上以引用块显示“当前回复的是用户哪句话”；思考期间收到的新消息会在服务端聚合处理，不向用户展示“打断”状态。
- 回复生成后做去重检查（与最近 assistant 消息相似度过高时切换模板）和安全自检：链接/内部字段/手机号/身份证号/越权承诺/导流其他店铺/投诉引导/政治敏感等会被拦截并安全兜底。
- 判别 LLM 输出再由代码做金额、授权额度、高风险、缺凭证、订单归属等硬约束复核；自验证结果写入 `decision.self_check`。
- 每次判定同时检查两个要素：`has_issue`（是否能得知用户反馈的问题）和 `has_evidence`（是否提供了凭证）；任一缺失时输出引导话术。
- 视觉摘要与文字描述不一致或无法相互确认时，进入 `EX-EVIDENCE-MISMATCH` 兜底：不自动赔付，转人工并请用户补充原始照片/视频。

## 输入日志设计

可直接使用 [data/sample_inputs/complex_log.json](data/sample_inputs/complex_log.json)；字段定义见 [data/sample_inputs/input_schema.json](data/sample_inputs/input_schema.json)。另外提供了两种日志形态示例：[legacy_log.json](data/sample_inputs/legacy_log.json)（单数 order/merchant/product、嵌套 conversation）和 [event_stream_log.json](data/sample_inputs/event_stream_log.json)（messages/order_snapshot/merchant_config/product_catalog/risk_signal/evidence 事件流，自动装配）。最小必填是 `current_message`（`user_id` 在单订单日志中可由订单自动推导），但为了展示复杂日志处理，建议包含以下结构：

| 字段 | 类型 | 说明 |
|---|---|---|
| `conversation_id` | string | 会话 ID，写入审计日志 |
| `user_id` | string | 下单账号标识；单订单可由 `orders[0].user_id` 推导 |
| `user_profile` | object | 昵称、账号年龄、会员等级等，可扩展 |
| `current_message` | string | 当前用户消息；必填 |
| `conversation_history` | array | 历史消息，支持 `role/content/timestamp/channel`；也兼容 `history`、`messages`、`conversation.messages` |
| `orders` | array | 订单信息；也兼容单数 `order`。每条含 `order_id/user_id/paid_at/shipment_status/delivered_at/items/paid_amount/logistics/after_sales_state/price_protection` |
| `merchant_config` | object | 商家授权与政策配置：`auto_refund_limit`、`high_risk_threshold`、`quality_claim_days`、`price_protection_days`、`allow_auto_quality_refund` |
| `products` | array | 商品信息：`product_id/name/category/returnable/unit_price/attributes`；也兼容单数 `product` |
| `knowledge_base` | object | 判定依据：`platform_rules`、`merchant_qa`、`industry_knowledge`；不传则使用内置演示知识库 |
| `user_risk` | object | `refund_rate`、`linked_accounts`、`blacklisted`、`risk_score`、`recent_refund_count_30d`、`same_address_accounts` |
| `evidence` | object | `provided`、`description`、`images`、`sufficient`、`suspected_fabricated` |
| `simulation` | object | 演示注入，如 `fail_tools: ["query_logistics"]` 模拟接口超时 |

### 历史对话的兼容格式

```json
[
  {"timestamp": "2026-11-26T20:15:44+08:00", "role": "user", "channel": "store_chat", "content": "还没发货"},
  {"role": "system", "content": [{"type": "text", "text": "订单状态快照：已付款未发货"}]},
  "也可以直接是字符串"
]
```

## 判定规则（演示口径）

| 规则 | 条件 | 结论 |
|---|---|---|
| R01 | 订单不存在 / 非本人订单 | 拒绝办理，不创建退赔工单 |
| R02 | 已付款未发货 + 退款/质量问题/无理由诉求 | 全额仅退款（模拟通过） |
| R04 | 质量问题 + 凭证充分 + 签收 ≤ 15 天 + 金额 ≤ 授权额度 | 退货退款（卖家承担运费） |
| R05 | 无理由 + 可退类目 + 签收 ≤ 7 天 + 商品完好 | 退货退款（买家承担退回运费） |
| R06 | 无理由超期 / 除外类目 / 不完好 | 不自动通过，说明依据 |
| R07 | 价保期内降价 | 按实付口径计算差额 |
| R08 | 高退款率 / 多关联账号 / 黑名单 / 可疑凭证 | 冻结自动赔付，转人工；不等于判定用户违规 |
| R09 | 赔付金额 > 商家授权额度 | 不自动执行，升级人工 |
| R10 | 明确要求人工 / 情绪激烈 | 安抚并转人工 |
| R11 | 发错货 / 货不对板 / 收到非订单商品（尤其图片与商品不相关） | 转人工核对库存、拣货记录和实际发货商品，不自动退款 |
| R12 | 多商品满减订单部分退货后剩余金额低于门槛 | 按实付口径重算优惠分摊，扣回优惠差额 |
| R13 | 超质量售后窗口但在质保期内 | 质保换新/补发/维修，转人工确认 |
| EX-* | 缺订单号、缺凭证、物流超时、多订单待确认、视觉证据与文字描述不一致、发错货等 | 追问、补材料或转人工 |

金额计算是纯函数逻辑；正式比赛前应把这里的演示政策替换为官方赛题给定的规则。

## 演示案例

界面下拉框内置 6 个核心案例，另有 3 种复杂日志格式示例；`evaluate.py` 内置 12 个规则/异常用例：

- 未发货退款（R02）
- 质量问题退货（R04）
- 七天无理由退货（R05）
- 风控拦截（R08）
- 订单号不存在（R01）
- 物流接口超时（EX-TOOL-TIMEOUT）
- 非本人订单（R01）
- 价保退差（R07）
- 质量问题缺凭证（EX-EVIDENCE）
- 超商家额度（R04/R09）
- 定制商品无理由（R06）
- 明确要求人工（R10）

## 客服工作台

主页面 `/` 是后台客服工作台，按淘宝客服对话形式展示：

- 左侧选择订单（订单号、商品、金额、售后状态）；点击订单会打开淘宝风格的独立订单详情页，再进入售后对话
- 中间是买家与客服的对话窗口；你是买家视角，可以输入文字、发送本地图片/视频
- 客服思考期间可以继续发消息，服务端会把新消息合并处理；页面只显示“客服正在处理”，不展示打断状态
- 右侧后台视图实时展示最新判定、命中规则、知识依据、工作流节点和工具轨迹
- 回复以引用块显示“回复的是买家哪句话”；页面有进线问候和快速确认
- `/workflow.html` 保留原来的工作流调试页

图片会保存到 `data/uploads/`，通过 `/uploads/<filename>` 展示；图片和视频都会进入多模态理解节点，图片直接送入视觉模型，视频先抽帧再送入视觉模型。

## 低延迟设置

- `DISABLE_THINKING=1`：向 OpenAI 兼容接口尝试发送 `thinking: {type: "disabled"}` / `reasoning_effort: "none"`。**实测当前 deepseek-v4.1-flash 仍会返回 `reasoning_content`，上游没有真正关闭思考**，该开关只在服务商支持时生效。
- `USE_LLM_REPLY=0`（默认）：回复生成走模板，避免第三次 LLM 调用；设为 `1` 才额外调用回复 LLM。
- `USE_LLM_JUDGE=1`（默认）：保留判别 LLM；设为 `0` 则完全走规则候选，响应最快，但不再有 LLM 判别。
- 判别 LLM 仍是 API 调用；如果上游提供非思考模型，可直接把 `OPENAI_MODEL` 换成该模型。
- 对话不设固定等待，界面先显示“客服正在处理”，服务端在消息到达时立即调度；连续输入会合并/重启当前轮次。
- 实测当前上游 `deepseek-v4.1-flash`：自动模式（规则快通道）通常不调用判别 LLM；判别 LLM 约 7.4 秒。`decision.timings_ms` 会记录 `facts_ms` / `judge_ms` / `total_ms`。

## 用户模拟器

界面输入区内置「用户模拟器」，支持两种模式：

1. **自定义案例**：从 `SIM_SCENARIOS` 选择场景（未发货退款、质量问题退货、可疑凭证/高风险、情绪激动/要求人工，以及 9 个赛题验收一键场景），直接执行内置复杂案例。
2. **API 模拟用户**：调用 `deepseek-v4.1-flash` 按人设、目标和订单事实生成一条真实的用户售后消息，再送入主工作流；未配置 Key 或调用失败时自动降级为自定义案例。

对应接口：

```bash
curl -s http://127.0.0.1:8000/api/simulator/scenarios
curl -s -X POST http://127.0.0.1:8000/api/simulate \
  -H 'Content-Type: application/json' \
  -d '{"mode":"llm","scenario":"quality"}'
```

## 测试与评测

```bash
python3 -m unittest discover -s tests -p 'test_*.py' -v
python3 evaluate.py                 # 离线规则抽取
python3 evaluate.py --with-model    # 真实模型：抽取 + 判别 LLM + 回复生成
```

当前验证：单元测试 40/40（含 15 条赛题验收用例）；离线批量评测 17/17；`deepseek-v4.1-flash` 已实测支持 `image_url` + `detail:auto` 的图片理解，视频按帧抽取后送入同一视觉通道。

## 数据库

默认 SQLite 文件：`data/aftersales.sqlite3`。三张表：

- `orders`：订单主数据 + 售后状态
- `tickets`：工单、判定结论、金额、命中规则、状态
- `audit_logs`：输入、事实、工具轨迹、结果全量留痕

界面右上角「重置演示数据」会清空工单/审计日志并恢复种子订单状态。

## 已知边界 / 下一步

- 退款为本地模拟写入，不接真实支付或淘宝接口。
- 假图识别目前是 `evidence.suspected_fabricated` 元数据标记 + 人工复核接口，不包含真实图像鉴真模型。
- 政策条款是演示口径，正式赛题发布后需要按官方规则替换。
- 抽取/判别/回复模型层可以替换为其他 OpenAI 兼容服务；规则候选、硬约束和状态写入逻辑不变。
- 用户模拟器目前是单轮生成；如需多轮对话，可在 `/api/simulate` 上循环调用模拟器与工作流。
