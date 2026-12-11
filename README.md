# 标本库盒签集中补打 · 排队排查台

标本库集中补打盒签时，单张迟迟不出，值班员无法判断它是**还在排队**，还是**占着工位没做完**。
本项目是一个可运行的排查页 + 进程内调度仿真：

- 按盒号提交**单张**或**整批**（支持逗号/空格/换行分隔、`A-101~A-108` 区间、自动去重）；
  单笔去重后最多 **50000 盒**，重叠区间与重号只保留首次出现；`POST /api/orders` 同时兼容
  单笔对象与 `{orders:[订单体,...]}` 数组（也接受裸数组），批内任一订单非法则整批 400、一笔不入队；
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
   「订单排查表」每行展示状态、工位、到达时间、等待/制签时长；表头可按**状态筛选**
   （全部/排队中/制签中/已暂停/已完成/已取消）、选择每页 20–200 条并**分页翻页/跳页**
   （上万单时只渲染当前页，轮询走分页快照）；点击行或「盒签」展开后，盒签时间线按
   **分段**加载（50/100/200 盒一段，可上一段/下一段/刷新），每枚盒签标注已出/制签中/暂停/待制与工位、工时。
6. 右侧「不变量校验」与「实时事件流」持续给出并发上限、盒号完整性、FIFO 顺序等证据。

## HTTP API

所有接口返回 JSON；错误形如 `{"ok":false,"error":"...","status":400}`。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 存活、PID、启动时间、uptime、工位/策略概览、`memory`（rss/heap 字节） |
| `GET /api/state` | 排查快照：`service`、`config`、`stations`、`events`（最新在前）、`overtakes`（全量计算后前 30）、`summary`（全量计数 + `earliestQueued` 最早排队单）。**不带分页参数时返回完整快照**（含全量 `orders[].boxNos/labels`，供小场景/旧客户端）；带 `status`/`statuses`、`page`、`pageSize`（兼容 `pageNum/pageNo/p/size/limit/perPage/page_size`、`offset`）时返回**轻量分页快照**：`orders` 仅当前页 DTO（含 `boxCount/boxPreview/progress/actions`，不含全量盒号）并带 `pagination` |
| `GET /api/orders` | 订单分页列表，参数同 `/api/state` 的筛选分页；返回 `{ok,orders,pagination,summary}` |
| `GET /api/orders/:id` | 单笔完整详情（含全量 `boxNos` 与逐签 `labels` 时间线） |
| `GET /api/orders/:id/labels` | **分段查看盒签状态**：`?offset=0&limit=100`（兼容 `page/pageSize`、`segment/size`）；每项含 `seq/boxNo/state`（`emitted/current/paused/pending`）及工位、时间、进度、工时 |
| `GET /api/orders/:id/boxes` | 分段查看盒号原文：`?offset=&limit=` |
| `POST /api/orders` | 提交订单。单笔 Body：`{"kind":"single","boxNo":"D-401"}` 或 `{"kind":"batch","boxes":"A-101~A-106, B-201"}`；也支持 `boxNos: [...]` / `text` / `boxInput`，`kind` 省略时按盒号数量推断。**批量数组**：`{"orders":[订单体,...]}`（或裸数组 `[...]`，每批最多 2000 笔）；每笔独立解析去重，单笔最多 **50000** 盒；全部解析通过后才统一入队，**任一非法整批 400 且一笔不入队**。单笔响应为完整 `order` DTO；超 2000 盒的大单以流式 JSON 返回等价完整 `boxNos`，压低内存峰值 |
| `POST /api/orders/:id/pause` | 暂停制签中的单（409 表示状态不对）；响应仅含动作后轻量 `order` |
| `POST /api/orders/:id/resume` | 恢复已暂停单（重新排队、断点续制） |
| `POST /api/orders/:id/cancel` | 取消排队/制签/暂停中的单 |
| `POST /api/config` | `{"mode":"fifo"|"single","labelMs":40..5000,"fairnessWaitMs":0..3600000}`（字段可选；在线生效，不重启、不中断在制单） |
| `POST /api/sample/load` | 载入本地样例（重置当前状态，返回场景 ID 与关键订单 ID、完整 state） |
| `POST /api/reset` | 清空订单与事件，策略恢复 fifo（进程不重启，PID 不变；labelMs/老化阈值保留） |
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

# 按状态筛选 + 分页看单（轻量页，不含全量盒号）
curl -s 'http://localhost:8080/api/state?status=queued&page=1&pageSize=50' | jq '.state.pagination, .state.summary.earliestQueued.id'

# 分段查看某大单的盒签状态（每段 100 盒）
curl -s 'http://localhost:8080/api/orders/O20261211-0001/labels?offset=0&limit=100' | jq '.segment.items[0:3]'

# 一笔请求提交多笔订单（64 批 × 256 笔即由此形态承载；任一非法整批 400 不入队）
curl -s -X POST http://localhost:8080/api/orders \
  -H 'Content-Type: application/json' \
  -d '{"orders":[{"kind":"single","boxNo":"M-1"},{"kind":"batch","boxes":"B-1~B-3"}]}' | jq '{ok,count}'

# 单笔 50000 盒（重叠区间/重号只留首次）
curl -s -X POST http://localhost:8080/api/orders \
  -H 'Content-Type: application/json' \
  -d '{"kind":"batch","boxes":"L-000001~L-050000 L-000001~L-002000 L-049901~L-050000"}' | jq '.order.boxCount'
```

仓库内附带两个零依赖核验脚本（都会自行拉起服务并断言）：

```bash
npm run e2e    # 18080 端口：原有 53 项调度语义 / 接口不变量核验
npm run load   # 18091 端口：32 笔重叠区间 50000 盒单 + 64 批共 16384 笔混合单，
               # 8 路 keep-alive 并发 2048 次分页/分段/暂停恢复/撤单/切策略，
               # 断言零硬失败、波次 ≤5s、峰值 RSS 较空闲增幅 ≤48MiB，并补验新接口语义
```

## 调度语义与不变量

- **工位**：固定 2 个，`STATION_COUNT=2`；任何策略、任何配置下并发制签工位不超过 2。
- **订单粒度**：一个订单派给一个工位后，按 `boxNos` 顺序逐张完成；当前签完成后同单续制下一张，
  直到全部出齐才释放工位（暂停除外）。
- **去重与出齐**：提交解析时对盒号精确去重并保持首次出现顺序（单笔最多 50000 盒；重叠区间、重号只留首次）；
  引擎按盒号下标顺序逐张遍历；`summary.boxIntegrityOk` 与页面校验卡持续核对「已出盒号集合 = 提交盒号集合且无重复」。
  盒号在服务端以 run 压缩的 `BoxStore` 存储（连续等宽数字区间压缩为一个描述符），万单 × 5 万盒规模下常驻内存仍保持低位。
- **等待时长** `waitMs = dispatchedAt - createdAt`（首次派单；排队中为实时值）。
- **制签用时** `printMs`：引擎 50ms 节拍累计的有效工时，暂停期间不累计；完成后定稿。
  每张签时长 = `labelMs × 确定性波动(0.65~1.35)`（由订单号+序号+盒号哈希决定），调节速度只影响新开始的签。
- **暂停**：仅允许 `printing` 订单；暂停后状态 `paused`、保存断点（下标/已累计工时/本签时长）、
  释放工位并立即触发派单；`resume` 回到排队集合按当前策略排序，从断点继续。
- **单张优先排序**：`single` 模式下候选排序键为 `(优先级类, createdAt, seq)`，
  单张类优先于批单类；等待 ≥ `fairnessWaitMs`（默认 7s）的批单进入与单张同级的公平通道，
  防止连续单张导致批单饿死（事件流会标注「批单等待老化，公平通道优先」）。
- **切回 FIFO**：排序键退化为 `(createdAt, seq)`，等候单、新接单与暂停后恢复的单统一按**原始到达顺序**派单
  （恢复不改变 `createdAt/seq/dispatchSeq`）。
- **大规模快照**：`/api/state` 带筛选/分页参数时只返回当前页轻量 DTO，汇总计数、最早排队单与前 30 越序
  仍对全量订单实时计算（越序枚举为 O(n) 有界扫描并缓存，仅在首次派单/撤单时失效，不再 O(n²) 两两比较）；
  盒签明细走分段接口，排查页轮询与展开都不会拉取全量盒号。
- **进程连续性**：配置/策略/阈值/样例/重置之外的所有操作都在同一进程内；`/api/health` 的 `pid` 与
  `uptimeMs` 可用于证明切换策略、在线改阈值乃至 `/api/reset` 时服务均未重启（PID 不变）。

## 目录结构

```
.
├── Dockerfile              # node:22-alpine，零依赖，含 healthcheck
├── docker-compose.yml      # 一键启动，端口 8080
├── package.json
├── server/
│   ├── index.js             # HTTP 路由 / 分页与分段 / 批量原子入队 / 静态资源 / 优雅关闭
│   ├── scheduler.js        # 调度引擎、策略、暂停恢复、增量指标、O(n) 越序、样例、分页快照
│   └── util.js              # 盒号解析/区间展开、BoxStore run 压缩、分页参数、格式化
├── public/
│   ├── index.html           # 排查页结构（状态筛选 / 分页条 / 分段容器）
│   ├── styles.css           # 运维控制台风格样式
│   └── app.js               # 分页轮询渲染、分段盒签、表单、策略切换、一键演练编排
└── test/
    ├── e2e-check.mjs        # 端到端不变量核验脚本（npm run e2e，53 项）
    └── load-check.mjs       # 万单 / 50000 盒 / 2048 并发操作与 5s、48MiB 预算核验（npm run load）
```
