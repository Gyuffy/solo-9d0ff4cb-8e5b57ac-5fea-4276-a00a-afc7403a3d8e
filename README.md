# 标本库盒签集中补打 · 排队排查台

标本库集中补打盒签时，单张迟迟不出，值班员无法判断它是**还在排队**，还是**占着工位没做完**。
本项目是一个可运行的排查页 + 进程内调度仿真：

- 按盒号提交**单张**或**整批**（支持逗号/空格/换行分隔、`A-101~A-108` 区间、自动去重）；
- 一键载入**本地样例**：一笔 8 盒批单 `SB-B1` 正在工位 1 制签，另有批单 `SB-B2` 占工位 2，
  更早到达的批单 `SB-B3` 与单张 `SB-S1/SB-S2` 排队；
- 每张订单展示**实际等待时长**（到达 → 首次派单）与**制签用时**（有效出签累计，暂停不计），
  以及工位占用、当前盒签进度、逐盒签时间线和实时事件流；
- 在线切换「**单张优先**」：运行时配置生效，**服务进程不重启**，工位始终只有 **2 个**；
- 样例批单暂停后释放工位，排队单张可**越过先到的批单**出签；连续送单时排队批单也能开工
  （单张优先 + 批单老化公平通道 + 两个工位并行）；
- 切换策略/暂停/恢复都不影响在制订单：**已开工的单按原盒号出齐，每个盒号在同一单内只出一次**；
- 切回「顺序派单」后，等候与新接订单一律按**到达顺序**派单。

技术栈：Node.js 内置模块（`http`/`fs`/`path`）+ 原生 HTML/CSS/JS，**零运行时依赖、无需 npm install**。

## 启动

### 方式一：Docker Compose（推荐）

```bash
docker compose up --build -d
# 查看日志
docker compose logs -f
# 停止
docker compose down
```

启动后访问：<http://localhost:8080>

- 端口可用环境变量覆盖：`PORT=8081 docker compose up --build`（容器内仍监听 8080，compose 会映射 `${PORT:-8080}:8080`）。
- 容器内置健康检查 `GET /api/health`。

### 方式二：本机直接运行

```bash
npm start            # 等价于 node server/index.js，默认端口 8080
PORT=8090 node server/index.js
```

## 页面操作指引（对应排查话术）

1. 顶部右侧切换 **顺序派单 / 单张优先**，切换立即生效，顶栏 PID 与运行时长不变。
2. 左上「① 按盒号提交补打」：
   - 「单张补打」输入一个盒号（如 `D-401`）提交；
   - 「整批补打」粘贴多个盒号或区间（如 `A-101~A-108`），提交前显示解析/去重后的数量。
3. 左中「② 本地样例与排查演练」：
   - **载入本地样例**：重置为预置场景（含历史时间线与已出签记录）；
   - **▶ 一键演练完整排查流程**：自动按下列剧本操作并给出逐项核验报告：
     载入样例 → 在线开单张优先（校验 PID 不变、工位仍为 2）→ 暂停 `SB-B1`
     → 观察 `SB-S1` 越过 `SB-B3` 先派到工位 1 → 连发 `E-501..503`
     → 等待批单 `SB-B3` 开工 → 切回 FIFO 并验证「先到批单先于后到单张派单」
     → 恢复 `SB-B1` 并校验 8 个原盒号顺序出齐、无重复。
4. 「③ 仿真与工位」可调节每盒签基准时长（80–1600ms，只影响之后开始的签），便于快速观察。
5. 中部「工位占用实时视图」显示两个工位当前订单、正在出的盒号与本张进度；
   「订单排查表」每行展示状态、工位、到达时间、等待/制签时长；点击行或「盒签」展开逐盒时间线。
6. 右侧「不变量校验」与「实时事件流」持续给出并发上限、盒号完整性、FIFO 顺序等证据。

## HTTP API

所有接口返回 JSON；错误形如 `{"ok":false,"error":"...","status":400}`。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 存活、PID、启动时间、uptime、工位/策略概览 |
| `GET /api/state` | 完整快照：`service`、`config`、`stations`、`orders`（含实时 waitMs/printMs/labels）、`events`（最新在前）、`overtakes`（越序记录）、`summary` |
| `POST /api/orders` | 提交订单。Body：`{"kind":"single","boxNo":"D-401"}` 或 `{"kind":"batch","boxes":"A-101~A-106, B-201"}`；也支持 `boxNos: [...]` / `text` / `boxInput`。`kind` 省略时按盒号数量推断 |
| `POST /api/orders/:id/pause` | 暂停制签中的单（409 表示状态不对） |
| `POST /api/orders/:id/resume` | 恢复已暂停单（重新排队、断点续制） |
| `POST /api/orders/:id/cancel` | 取消排队/制签/暂停中的单 |
| `POST /api/config` | `{"mode":"fifo"|"single","labelMs":380,"fairnessWaitMs":7000}`（字段可选） |
| `POST /api/sample/load` | 载入本地样例（重置当前状态，返回场景 ID 与关键订单 ID） |
| `POST /api/reset` | 清空订单与事件，策略恢复 fifo（进程不重启） |
| `GET /api` | 接口清单 |

### 快速验证示例

```bash
# 健康检查
curl -s http://localhost:8080/api/health

# 载入样例
curl -s -X POST http://localhost:8080/api/sample/load | jq .scenario

# 在线开启单张优先
curl -s -X POST http://localhost:8080/api/config \
  -H 'Content-Type: application/json' -d '{"mode":"single"}'

# 暂停样例批单
curl -s -X POST http://localhost:8080/api/orders/SB-B1/pause

# 提交一张单张
curl -s -X POST http://localhost:8080/api/orders \
  -H 'Content-Type: application/json' -d '{"kind":"single","boxNo":"D-999"}'

# 查看完整排查快照（等待/制签时长、越序记录、事件流）
curl -s http://localhost:8080/api/state | jq '.state.orders[] | {id,status,waitMs,printMs,stationId}'
```

仓库内附带零依赖端到端核验脚本（会自行在 18080 端口拉起服务并断言全部关键不变量）：

```bash
npm run e2e
```

## 调度语义与不变量

- **工位**：固定 2 个，`STATION_COUNT=2`；任何策略、任何配置下并发制签工位不超过 2。
- **订单粒度**：一个订单派给一个工位后，按 `boxNos` 顺序逐张完成；当前签完成后同单续制下一张，
  直到全部出齐才释放工位（暂停除外）。
- **去重与出齐**：提交解析时对盒号精确去重（每单最多 500 盒）；引擎只遍历原始列表一次；
  `summary.boxIntegrityOk` 与页面校验卡持续核对「已出盒号集合 = 提交盒号集合且无重复」。
- **等待时长** `waitMs = dispatchedAt - createdAt`（首次派单；排队中为实时值）。
- **制签用时** `printMs`：引擎 50ms 节拍累计的有效工时，暂停期间不累计；完成后定稿。
  每张签时长 = `labelMs × 确定性波动(0.65~1.35)`（由订单号+序号+盒号哈希决定），调节速度只影响新开始的签。
- **暂停**：仅允许 `printing` 订单；暂停后状态 `paused`、保存断点（下标/已累计工时/本签时长）、
  释放工位并立即触发派单；`resume` 回到排队集合按当前策略排序，从断点继续。
- **单张优先排序**：`single` 模式下候选排序键为 `(优先级类, createdAt, seq)`，
  单张类优先于批单类；等待 ≥ `fairnessWaitMs`（默认 7s）的批单进入与单张同级的公平通道，
  防止连续单张导致批单饿死（事件流会标注「批单等待老化，公平通道优先」）。
- **切回 FIFO**：排序键退化为 `(createdAt, seq)`，等候单与新接单统一按到达顺序派单。
- **进程连续性**：配置/策略/样例之外的所有操作都在同一进程内；`/api/health` 的 `pid` 与
  `uptimeMs` 可用于证明切换策略时服务未重启。

## 目录结构

```
.
├── Dockerfile              # node:22-alpine，零依赖，含 healthcheck
├── docker-compose.yml      # 一键启动，端口 8080
├── package.json
├── server/
│   ├── index.js             # HTTP 路由 / 静态资源 / 优雅关闭
│   ├── scheduler.js         # 调度引擎、策略、暂停恢复、指标、样例、快照
│   └── util.js              # 盒号解析/区间展开、格式化
├── public/
│   ├── index.html           # 排查页结构
│   ├── styles.css           # 运维控制台风格样式
│   └── app.js               # 轮询渲染、表单、策略切换、一键演练编排
└── test/e2e-check.mjs       # 端到端不变量核验脚本
```
