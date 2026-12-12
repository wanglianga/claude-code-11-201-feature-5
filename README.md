# 乐团排练谱台（Rehearsal Score Workbench）

在随题的 **React 19 + TypeScript + Vite 6** 谱台（`fixture` 的 0-1 交付）上完成的排练入口。
核心不是“每触发一次定时器就推进一拍”的旧台，而是一个**以浏览器单调时钟（`performance.now()`）
为唯一真相源的排练时钟**：暂停冻结拍内位置、改速保留当前拍已走过的比例、主线程被投影电脑
卡顿阻塞几百毫秒后按排练时间一次性追平并直接指向当前演奏拍；最近 24 拍核对单完整保留实际
经过顺序、拍首相对本次开始的时间与主动定位标记。

- 两份合成谱 `public/scores/A-frozen.json`、`B-frozen.json`：各 96 小节、每小节 4 拍、每组 16 小节；
  音高 0–11，音符几何沿用附件约定 `left = 7 + 8×index`、`top = 44 − 3×pitch`。
- **B 谱只更正第 1、70 小节的第一音**（A：第 1 小节首音 `7`、第 70 小节首音 `10`；
  B：分别为 `9`、`0`，其余 382 小节逐音相同，已由验收脚本逐音比对）。
- 纯前端静态应用：**无后端、无登录、无测试账号**（不需要任何账号即可使用与验收）。

---

## 1. 本地启动

运行时使用任务容器预装的 Node 22（`/opt/node-22/bin/node`、`/opt/node-22/bin/npm`）；
在任意装有 Node ≥ 20 的机器上同样适用。npm 源已配置为 `https://registry.npmmirror.com`。

```bash
# 安装依赖（生成的 package-lock.json 已随包提供，推荐 npm ci）
npm ci

# 本地开发（http://127.0.0.1:5173 ，热更新）
npm run dev

# 构建发布版到 dist/（相对 base ./，可托管在任意静态站点根或子路径）
npm run build

# 本地预览发布版（http://127.0.0.1:4173 ，严格端口）
npm run preview
```

浏览器打开 `http://127.0.0.1:4173/`（或 dev 的 `http://127.0.0.1:5173/`）即可使用：

1. “起始/定位小节”选 `16`（默认），点 **定位** 可先把画面放到第 16 小节第一拍（待开始）；
2. 点 **开始** 从第 16 小节第 1 拍以 **240 ms/拍** 起拍；
3. 演奏中可随时切换每拍时长 **240 / 400 / 160 ms**（保留当前拍内比例）、**暂停/继续**
   （冻结拍内位置，继续时走剩余部分）、切换 **A/B 谱**（只换谱面，不动时钟与记录）、
   选择小节后点 **定位**（从所选小节第一拍重新起拍，核对单打 `主动定位` 标记）；
4. 点 **核对单（n）** 打开最近 24 拍清单：按本次实际经过顺序列出
   `#序号 第 X 小节 · 第 Y 拍 +相对本次开始的毫秒数`，起点/主动定位/漏画拍各有标签；
   不足 24 拍时显示实际条数。

### 一键 Docker / Compose（静态站点发布）

```bash
docker compose up --build -d
# 打开 http://127.0.0.1:8080/   （容器内 nginx 监听 80，映射宿主机 8080）
docker compose down
```

`Dockerfile` 为多阶段构建：`node:22-alpine` 中 `npm ci --omit=dev && npm run build`
（Vite/React 在 `dependencies` 中，构建不需要 Playwright/TypeScript 开发依赖），
再把 `dist/` 拷入 `nginx:1.27-alpine`，配置见 `docker/nginx.conf`
（带 gzip、长缓存与 SPA 回退）。`dist` 使用相对路径 base，也可以直接把 `dist/`
整体上传到任意静态托管（Nginx/对象存储/GitHub Pages 子目录等）；
已用本地静态服务器把 `dist` 挂在 `/stand/` 子路径下用 Chromium 实测可正常启动并拉取谱源。

> 说明：当前任务执行容器内没有 Docker 守护进程（无 `docker`/`podman`/socket），
> 因此镜像构建本身未在本容器内执行；镜像内构建的等价产物 `dist/` 已通过
> `vite preview`、子路径静态服务器与 Chromium 全量验收（见下）。

---

## 2. 时序与记录语义（实现要点）

代码位于 `src/engine.ts`（框架无关的 `RehearsalEngine` 单例）与 `src/App.tsx`。

- **时间线段模型**：每条运行线段记 `{ wall0, pos0, period }`，连续拍位置
  `pos = pos0 + (performance.now() − wall0) / period`；整数部分即当前拍。
  每个拍首的排定时刻由线段公式解析得到，而不是回调触发时的时间戳，因此回调迟到、
  主线程阻塞都不会污染拍首时间。
- **唯一跟拍调度链**：任意时刻至多一个自链 `setTimeout`，目标是“下一个未记录拍首 + 6 ms
  唤醒保护”，正常情况下每拍恰好一次回调；回调内 `advance()` 一次性追平所有越过的拍
  （阻塞漏画的拍全部入单、时间为其真实排定拍首），随后只把画面跳到当前拍，**绝不逐拍补放**。
- **改速保比例**：改拍长时先结算到点击时刻，再以同一连续位置、同一墙钟锚点替换线段周期，
  当前拍已走过的无量纲比例不变。
- **暂停冻结**：暂停在操作时刻结算并保存连续位置、清除待发链；恢复时从冻结位置开新线段，
  暂停墙钟时长不计入演奏时间线（核对单时间坐标仍为浏览器墙钟相对本次起点，故包含暂停间隔，
  与“实际操作时刻以浏览器记录为准”的验收方式一致）。
- **主动定位**：跳到 `(bar−1)×4` 全局拍并立即产生 `kind:'seek'` 记录与序号标记；
  历史记录只追加不截断，定位越过的小节不产生任何记录；未开始时的“定位”只设定待起拍位置。
- **打开核对单即结算**：`openChecklist()` 先把时钟同步到打开瞬间再读末行并记 op，
  保证助理打开清单时立即看到“打开时已开始的最新一拍”，不受调度抖动影响。
- **回调预算**：跟拍链只用一个自链定时器，无 `setInterval`、无 `requestAnimationFrame`
  循环、无 Web Worker；引擎暴露 `stats.chainExecuted/chainRegistered`。
  验收脚本另外在页面注入定时器/RAF 包装计数，按“开始演奏→最后暂停”区间统计增量。

### 页面验收钩子（供自动化/交班核验）

- DOM 选择器沿用并增强附件约定：`#transport`、`#period`（240/400/160）、`#target`（1–96）、
  `#seek`、`#edition`（A/B）、`#status`（含 `data-beat/data-bar/data-beat-in-bar/
  data-playing/data-period/data-edition`）、`#score article[data-bar]`、
  `.note[data-pitch]`、`article.active`、`#marker`、`#beat-dots`、`#group-label`、
  `#checklist-panel`、`#checklist .ck-row`（含 `data-beat-index/data-bar/data-beat/
  data-time/data-kind/data-seek/data-missed`）、`#checklist-count`、`#checklist-toggle`。
- 全局 API `window.__rehearsal`：`getState() / getRecords() / getVisible() / getOps() /
  getBlocks() / getFrames() / getStats() / dump()`，以及动作 `toggle() / setPeriod(p) /
  seekBar(bar) / setEdition(e) / openChecklist()` 和阻塞注入
  `armBlock({offsetMs, durationMs})` + `waitBlock()`。
  其中 `armBlock` 以“第 16 小节末拍结束（全局拍 64 拍首）”为基准，按 `offsetMs = −80/+80`
  安排一次 420 ms 的纯忙等主线程阻塞，并在 `ops/blocks` 中记录浏览器实测区间。
- `frames` 是每次 React 提交后 `useLayoutEffect` 记录的“实际呈现帧”：时刻、拍号、版本、
  高亮小节 DOM、`#status` 的 data 属性与该小节真实渲染音高，用于逐帧核对。

---

## 3. 自动化验证（本题验收方式）

`scripts/verify.mjs` 是零业务依赖的 Playwright 验收脚本（优先用项目内 `playwright`，
找不到时回退到任务镜像预装的 `/opt/node-22/lib/node_modules/playwright` 与
`~/.cache/ms-playwright/chromium-1255`）。它以 **800×680 视口 + CDP `CPUThrottlingRate=4`**
启动 Chromium，完整执行题目规定的时序并做独立参考时序器比对：

```bash
npm run build          # 先构建发布版
npm run verify         # 默认 http://127.0.0.1:4173/ ；不可达时脚本自动拉起 vite preview 并在结束后关闭
# 也可指定已运行的站点：APP_URL=http://127.0.0.1:4173/ npm run verify
```

脚本覆盖 4 个场景、共 76 项断言，全部通过时退出码 0，并写出：

- `verification/report.json`：每项断言、浏览器记录的 ops/records/frames/blocks/stats
  指标与独立参考时序比对结果；
- `verification/artifacts/*.png`：两种阻塞恢复瞬间、两段终态（切 B+定位 70+160+暂停）、
  28 拍窗口、B 谱第 70 小节的截图；
- `verification/verify-run-*.log`：历次运行控制台日志。

场景与题目脚本一一对应：

1. **main-before / main-after（各跑一遍完整主时序）**：第 16 小节 @240 起拍 →
   约 650 ms 暂停 → 约 320 ms 恢复 → 约 160 ms 改 400 →
   分别在第 16 小节末拍按排练时间应结束前约 80 ms / 后约 80 ms 注入 420 ms 阻塞
   → 恢复后立即打开核对单并核对谱组（第 2 组 17–32）、拍点、核对单 120 ms 可达性
   → 演奏中切 B → 定位 70 → 约 140 ms 改 160 → 约 610 ms 暂停 → 完整记录核对。
2. **window28**：从第 16 小节首拍持续到第 28 个拍首（第 22 小节第 4 拍）即暂停，
   核对最近 24 拍恰为 `#5 第17小节第1拍 +960 ms` … `#28 第22小节第4拍 +6480 ms`，
   相邻间隔 240 ms、序号连续。
3. **static-scores**：A/B 两版 × 6 个谱组（1–16/17–32/…/81–96）共 192 个小节的
   DOM 音符与 JSON 谱源逐音一致；专项确认 B 第 1 小节首音 `9`、第 70 小节首音 `0`。

### 最近一次实测结果（本容器内真实执行）

连续多次 `npm run verify` 均为 **76/76 通过、退出码 0**
（见 `verification/verify-run-final2.log`、`verify-run-final3.log` 与
`verification/report-canonical.json`、`report.json`）。代表性指标（4× CPU 降速）：

| 指标 | 阻塞在末拍结束前 80ms | 阻塞在末拍结束后 80ms | 判据 |
| --- | --- | --- | --- |
| 阻塞起点相对排定结束的误差 | ≤ 0.3 ms | ≤ 2.2 ms（多次运行 ≤1 ms） | 实际区间以浏览器记录为准 |
| 实测阻塞时长 | 420.1 ms | 420.0 ms | 420 ms |
| 解除后首个正确拍点帧延迟 | 10.2–19.3 ms | 6.0–7.1 ms | ≤ 120 ms |
| 核对单出现解除时最新一拍 | 13.8–22.9 ms | 6.4–7.1 ms | ≤ 120 ms |
| 平稳段高亮相对拍首偏差 | 所有平稳拍均未提前高亮；最小延迟约 +4.9 ms，最大延后 +43.9 ms | 最小延迟约 +5.8 ms，最大延后 +18.2 ms | 提前 ≤20 / 延后 ≤100 ms |
| 拍首时间 vs 独立参考时序器 | 最大误差 **0 ms** | 最大误差 **0 ms** | ≤ 20 ms |
| 回调执行 / 预算 `2N+8`（主场景 N=11） | 跟拍链 9、页面全部定时/RAF 增量 10 / 30 | 9 / 10 / 30 | ≤ 2N+8 |
| 28 拍窗口（N=28） | — | 跟拍链 27、全部增量 27 / 预算 64 | ≤ 2N+8 |

两个阻塞变体中，恢复时引擎/画面均直接指向**阻塞解除瞬间实际正在演奏的拍**
（前阻塞变体为第 17 小节第 1 拍，后阻塞变体为第 17 小节第 2 拍，随实际操作时刻变化，
脚本用独立时序器按浏览器记录的 op/block 时间逐次推算），恢复后没有任何帧回补更早的拍；
`漏画` 标签正确落在阻塞区间内开始的拍首行上。主时序终态截图显示：B 谱第 70 小节首音
为更正后的 `0`，定位行 `#7 第70小节·第1拍 +1909ms 主动定位` 保留在完整清单中，
其前 6 条定位前记录（含起点与漏画行）全部保留，定位越过的 17–69 小节无任何补录。

复现实验脚本本身也可作为交班后的回归入口；在没有预装 Playwright 浏览器的机器上：

```bash
npm ci                      # 会安装 devDependencies 中的 playwright@1.65.1
npx playwright install chromium
npm run build && npm run verify
# 若只想用系统 Chromium，可在 scripts/verify.mjs 的 launch 中指定 executablePath，
# 或设置 PLAYWRIGHT_BROWSERS_PATH 指向已有 ms-playwright 缓存。
```

---

## 4. 离线练习页（无网络排练室场景）

乐手出发前从谱台领取**单个 HTML 文件**，在断网机器上双击即可看谱、听预备拍与示范录音。
入口为谱台右上角的「离线练习下载工作台 →」（构建产物 `offline.html`，
开发态 `http://127.0.0.1:5173/offline.html`、预览态 `http://127.0.0.1:4173/offline.html`）。

### 4.1 演奏顺序与选段规则

固定使用当前 **A 谱** 的 100 个演奏位置：

```
第 1–8 小节（第一遍） → 第 5–8 小节（第二遍） → 第 9–96 小节
```

- 同一小节两遍共用同一份正文录音，仅预备拍按遍次区分（`lead-1.pcm` / `lead-2.pcm`），
  乐手可凭预备拍差异判断自己处在哪一遍。
- 下载从**所选纸谱小节的首次演奏位置**开始，取指定数量的位置（首次出现按上表先后判定，
  如第 5 小节的首次位置是第一遍）。题目两个范围：
  - 第 5 小节起 12 处 → `5p1,6p1,7p1,8p1,5p2,6p2,7p2,8p2,9p1,10p1,11p1,12p1`（长件）
  - 第 70 小节起 4 处 → `70p1,71p1,72p1,73p1`（短件）
- 选段若包含没有试听来样的小节，工作台会列出缺失小节并禁止制成（题目两个范围均有完整录音）。

### 4.2 离线页能力

文件打开自身即可用，**无任何外部资源引用**，单独移到空目录、断网 Chromium 中照常工作：

- **上一处 / 下一处**：到选段首尾保持在边界（不越界）。
- **试听当前一处**：先放当次预备拍（4,000 样本），再放正文示范（24,000 样本）。
- **从当前处起连练三处**：连续排定 3 个位置，到文件结尾自动停止（末段可能只响 1–2 处）。
- 屏上随实际播放显示小节、遍次、标注（连奏/轻收/保持/点奏）与真实音符（音高 0–11）。
- 主动切换位置、重按试听或改为连练时，上一指令的声音立即停止，后到的旧声音不会在新位置出现。

### 4.3 音频参数化与逐样本口径

附件 12 个正文与 2 个预备拍 PCM（16,000 Hz、单声道、有符号 16 位小端）经逆向分析后
**全部可由公式/模板逐样本重建**（`npm run offline:validate` 对 296,000 个原始样本核对，零差异）：

- 正文按谱面音符数均分（每音 `24000/音符数` 样本，相位每音重置）：
  `s = round(env(j,L) · A · (sin(2πfj/16000) + 0.13·sin(4πfj/16000)))`，
  其中 `f = 440·2^((p−9)/12)`、`A = 7500 + 300·(小节号 mod 7)`；
  包络为 16 样本零间隔 + 90 样本线性起音 + 保持 + 180 样本线性收音 + 90 样本零尾。
- 预备拍为非谐波节拍音，保留 16 个 79 样本 int16 模板（两遍各 8 个），按固定布局摆放。
- 每个演奏位置输出 28,000 样本，预备拍与正文、相邻位置之间在 16 kHz 时间标尺上
  **零空隙、零重叠**，样本值与原始来样完全相等（容差 ±1 样本 / ±1 个 16 位单位，实测 0）。

### 4.4 资源与时序预算（实测）

| 指标 | 判据 | 实测（800×680、4× CPU 降速、断网 Chromium） |
| --- | --- | --- |
| 长件 `A-5-12.html` 真实下载大小 | ≤ 540 KiB | **21,056 字节（20.6 KiB）** |
| 短件 `A-70-4.html` 真实下载大小 | ≤ 272 KiB | **20,915 字节（20.4 KiB）** |
| 应用持有的解码音频样本峰值 | ≤ 240 KiB（245,760 B） | **226,528 B**（2 个 28,000 帧 Float32 槽 224,000 B + 预备拍模板 2,528 B） |
| 冷开到首谱可见可操作 | ≤ 350 ms | **约 188–309 ms**（多次运行） |
| 命令到首声（试听/连练，未被取消） | ≤ 200 ms 内开始发声 | **≤ 20 ms** |
| 谱面相对发声切入的更新 | 不得提前；切入后 ≤ 60 ms | 不提前，实测 0–14 ms |
| 预备拍/正文/相邻位置接合 | 空隙或重叠 ≤ 1 样本、幅值差 ≤ 1 | **0 样本、0 差值** |

内存策略：播放器只保留「当前 + 下一位置」两个 AudioBuffer 槽位，连练第一处结束后
立刻回收其槽位再渲染第三处，任何瞬间不存在第三个在留解码缓冲；预备拍模板按需解码，
页面内置显式台账（`window.__offline.state().decodedPeak`）可随时核对高水位。
HTML 内的 JSON 文本、base64 媒体属于浏览器内部不可由页面按样本访问的资源，按题意另计，
不计入解码样本峰值。

### 4.5 本地构建与验证命令

```bash
# 1) 逐样本校验音频模型对附件全部 PCM 的重建（296,000 样本零差异）
npm run offline:validate

# 2) 直接用 Node 构建两个单文件离线页（与浏览器下载产物逐字节一致）
node scripts/offline/build-offline.mjs 5 12 downloads/A-5-12.html
node scripts/offline/build-offline.mjs 70 4 downloads/A-70-4.html

# 3) 全量 Playwright 验收（自动拉起 vite preview，亦可 APP_URL=... 覆盖）
npm run build
npm run offline:verify
```

`scripts/offline/verify-offline.mjs` 覆盖题面全部复现与核对项，共 76 项断言，
通过时退出码 0 并写出 `verification/offline-report.json`（含冷开、各命令首声等待、
跨遍次连练接合样本位置、谱面翻转延迟、解码峰值等结构化指标）：

1. 800×680 Chromium 中经谱台工作台**实际触发浏览器下载**两个文件，并与 Node 构建产物逐字节比对；
2. 两文件分别在**全新断网上下文**打开；先只复制单个 HTML 到空目录再打开，确认可移植；
3. 打开即第一处谱面、冷开 ≤350 ms；刚打开状态下切换无任何声源且出画立即跟随；
4. 从第 7 小节第一遍连练三处，逐样本核对 `7p1 → 8p1 → 5p2` 的实际声音
   （第三处预备拍确为 lead-2）与谱面翻转，接合空隙/重叠为 0；
5. 退回第二遍首项，试听后立即切前一处再试听，确认旧源已停、只响新位置；
   另核重按试听、试听中转连练的取消语义；
6. 短件走到末项/首项验证边界夹取；从倒数第二处连练确认只响两处；
7. 完整听过一次相同片段后复查切换、回跳的声音与出画及首声等待；
8. 全量复核首声 ≤200 ms、解码峰值 ≤240 KiB、文件大小与无页面错误。

本应用为纯前端静态应用，**无后端、无登录、无测试账号**。

---

## 5. 目录结构

```
.
├── Dockerfile              # 一键镜像（node 构建 + nginx 静态托管）
├── docker-compose.yml      # docker compose up --build → :8080
├── docker/nginx.conf       # 静态站点配置（相对 base / gzip / 缓存 / 回退）
├── index.html / offline.html    # 谱台入口 / 离线下载工作台入口（Vite 多页）
├── package.json / package-lock.json
├── tsconfig.json / vite.config.ts
├── public/scores/
│   ├── A-frozen.json, B-frozen.json            # 题目谱源（原样复制）
│   └── offline/                                 # 试听目录 rehearsal.json + 12 正文/2 预备拍 PCM
├── src/
│   ├── main.tsx            # 挂载 + 安装 window.__rehearsal
│   ├── App.tsx             # 控制台、谱组、拍点、核对单、逐帧记录
│   ├── engine.ts           # 排练时钟/线段时序/记录/调度链/阻塞注入钩子
│   ├── style.css           # 谱面几何与全部 UI 样式
│   ├── vite-env.d.ts
│   └── offline/            # 离线练习子系统
│       ├── Workbench.tsx        # 谱台内下载工作台（React）
│       ├── main.tsx / workbench.css
│       ├── engine.mjs           # 选段规则、载荷组装、单文件 HTML 打包（浏览器/Node 共用）
│       ├── engine.d.mts         # 上者的 TS 类型声明
│       ├── audio-model.mjs      # PCM 逐样本参数化模型（正文公式 + 预备拍模板）
│       └── player-runtime.js    # 内联进每个离线 HTML 的自包含播放器
├── scripts/
│   ├── verify.mjs                  # 76 项断言的谱台 Playwright 全时序验收
│   └── offline/
│       ├── validate-model.mjs     # 296,000 PCM 样本逐样本重建校验
│       ├── build-offline.mjs      # Node 侧单文件离线页构建器
│       ├── verify-offline.mjs     # 76 项断言的离线页全量 Playwright 验收
│       └── smoke.mjs              # 离线页快速冒烟脚本
├── downloads/              # 构建出的两个交付离线 HTML（A-5-12 / A-70-4）
├── dist/                   # 已构建发布版（npm run build 可重建）
└── verification/           # report.json、offline-report.json、日志、截图
```

## 6. 交班重建清单

1. 拿到本包后在根目录执行 `npm ci`（Node ≥ 20；本任务镜像为 Node 22.14）。
2. `npm run build` 重建 `dist/`；可用 `npm run preview` 本地核验，或
   `docker compose up --build -d` 一键发布到 `http://localhost:8080`，
   也可把 `dist/` 原样上传任意静态站点（支持子路径）。
3. 谱台回归验收：`npm run verify`（需 Chromium；任务镜像已自带 Playwright 与浏览器缓存，
   脚本会自动回退到全局安装）。查看 `verification/report.json` 中
   `failedChecks === 0` 即达标。
4. 离线练习回归：`npm run offline:validate && npm run offline:verify`，
   查看 `verification/offline-report.json` 中 `totals.failed === 0` 即达标；
   交付文件在 `downloads/`，也可经 `offline.html` 工作台在浏览器内重新下载。
