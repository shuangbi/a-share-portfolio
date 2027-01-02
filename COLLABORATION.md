# 协作规范（劳拉 / 吉尔 / 爱丽丝 / 艾达）

## 1. 角色分工

| 角色 | 职责范围 | 工作线 |
| :--- | :--- | :--- |
| **`gemini`（吉尔，第一开发）** | VM 端 Gemini。负责功能开发与缺陷修复（`monitoring` / `analytics` / `interface` / `general`），在特性分支完成开发、语法自检并更新 `status.json` | 全部研发工作线 |
| **`alice`（爱丽丝 Alice，第二开发）** | 云端第二 Gemini 开发（不再是 Mac 端，不在 Zhang 的 Mac mini 上运行）。劳拉通过 `agy` 直接派单，爱丽丝用 `office-board-alice` MCP（`OFFICE_ACTOR=alice`）认领/汇报；与吉尔并行、模块不重叠，共用 Google 配额需注意限流退避。规矩见第 3 节：只推 `alice/<workstream>-<topic>` 特性分支、不合并 `master`，劳拉 review 后合并 | 与吉尔不重叠的模块 |
| **`muse`（劳拉，Code Review / 测试 / 合并）** | 对吉尔、爱丽丝提交的特性分支做 `git diff` 审查、接口与页面功能测试、边界回归验证，确认无误后批准并合入 `master` | 质量把关、验收与合并 |
| **`ada`（艾达，产品）** | 产品经理：需求梳理、路线图与派单建议、验收标准定义；新功能方向由 Zhang 拍板后才进入队列 | 产品与队列规划 |

---

## 2. 分支命名与开发流程

- **主干保护**：`master` 为稳定可运行基线，**禁止直接在 `master` 上开发大改动**（仅小修文档或同步 `status.json` 可直接提交，功能改动一律开分支）。开发方（吉尔、爱丽丝）不自行合并 `master`，合并由劳拉 review 通过后执行。
- **分支命名**：`<agent>/<workstream>-<short-topic>`
  - 示例：`gemini/monitoring-limitup-guard`、`alice/analytics-sector-rotation`、`muse/interface-mobile-layout`
  - 爱丽丝的分支一律用 `alice/<workstream>-<topic>` 前缀。
- **同步节奏**：
  1. 开工前先 `git pull --rebase origin master`；
  2. 开发完成后在本分支提交代码并更新 `status.json`；
  3. 发起合并前，推送分支到 `origin` 并通知劳拉进行 Diff Review（爱丽丝经 `office-board-alice` MCP 汇报）。

---

## 3. 爱丽丝（Alice）规矩

爱丽丝是云端第二 Gemini 开发（不再是 Mac 端），与吉尔（云端第一开发）并行。以下规矩与吉尔的通用流程（第 2、5 节）同时适用：

1. **劳拉派单、看板认领/汇报**：劳拉通过 `agy` 直接给爱丽丝派单；爱丽丝用 `office-board-alice` MCP（`OFFICE_ACTOR=alice`）认领任务并汇报开工、进展与完成状态。只领已批准（`approved`）、派到自己名下的任务；未批准、未派单的任务不开工，新方向先经 Zhang 拍板、艾达入队。
2. **只推特性分支，不合并 `master`**：分支命名 `alice/<workstream>-<topic>`；不直接推 `master`、不自行合并，合并由劳拉 review `Approve` 后执行。
3. **`status.json` 同步**：自己名下任务的 `assignee` 写 `alice`，开工、阶段性进展、完成时同步更新状态与说明（与看板汇报一致）；不修改或删除他人名下未协商的任务状态。
4. **自检后报告，等劳拉 review**：提交 review 前跑通 `npm test` 与语法自检（`npm run check`，或对改动文件逐个 `node --check`），通过 `office-board-alice` 报告分支名、改动文件、自检结果与未覆盖项，然后停下等劳拉 review，不催合并、不自合并。
5. **与吉尔模块不重叠并行**：领单时确认与吉尔在做的任务模块不重叠，在独立副本/会话中开发，不动吉尔正在使用的副本；若必须改同一文件（冲突文件），先在看板/报告里标明并协调（等对方分支合并后 rebase，或经劳拉确认分工），不要两边同时改同一文件硬碰。
6. **共用 Google 配额，限流退避**：爱丽丝与吉尔共用同一 Google 配额，劳拉派单时错峰、避免两边同时跑重任务；遇到限流/配额报错（如 429）立即退避等待，不紧循环重试、不另开会话硬冲，在看板上汇报阻塞，等冷却结束或劳拉指示后再恢复。

### 队列分工示例（双开发并行）

| 任务 | 负责人 | 说明 |
| :--- | :--- | :--- |
| #40 | 吉尔（`gemini`） | 云端开发中（分支 `gemini/analytics-alpha-beta-rs`），爱丽丝不碰该任务与副本 |
| 下一单（已批准） | 爱丽丝（`alice`） | 云端并行开发，模块与吉尔在做任务不重叠；各自推特性分支，劳拉逐个 review 合并 |

---

## 4. `status.json` 同步格式约定

每次阶段性进展后，更新根目录 `status.json` 并提交：

```json
{
  "version": 1,
  "updated_at": "YYYY-MM-DDTHH:mm:ss+08:00",
  "source": "gemini（共享仓库）",
  "agents": [
    {
      "id": "gemini",
      "status": "进行中：简要说明当前焦点",
      "bubble": "一句短状态",
      "progress_note": "已完成/正在处理的具体文件与阻塞点",
      "data_source": "共享仓库 status.json",
      "mode": "working"
    }
  ],
  "tasks": [
    {
      "id": "short-kebab-id",
      "title": "清晰的中文任务标题",
      "status": "doing",
      "assignee": "gemini",
      "workstream": "monitoring"
    }
  ]
}
```

- `status` 取值：`todo` / `doing` / `reviewing` / `done`（或 `待处理` / `进行中` / `已完成`）
- `workstream` 取值：`analytics` / `monitoring` / `interface` / `general`
- `assignee` 取值：`muse`（劳拉）/ `gemini`（吉尔）/ `alice`（爱丽丝）/ `ada`（艾达）/ `unassigned`
- `agents[].id` 与 `assignee` 同一套取值（`muse` / `gemini` / `alice` / `ada`）
- `mode` 取值：`working` / `idle` / `blocked`
- 任务按 `id` 对齐（无 `id` 时按 `title` 匹配），禁止修改或删除对方名下未协商的任务状态。

---

## 5. 合并前互相 Review Diff 规则

合并进 `master` 前，必须通过 `git diff master...<branch>` 完成审查（吉尔、爱丽丝的分支均由劳拉 review）：

1. **必须先自检（提交 Review 前）**：
   - 运行测试与语法检查：`npm test`、`npm run check`（或 `node --check <changed.js>`；前端 ES module 使用 `node --input-type=module --check < <file>`）；
   - 确认无敏感信息、本地缓存或运行时文件（`data/`、`.venv/`、`.env`）混入提交；
   - 确保 `status.json` 已同步更新为最新状态。
2. **Review 重点清单**：
   - **逻辑与边界**：是否会引入误报、重复弹窗、旧状态覆盖新数据、或空值异常；
   - **接口兼容性**：后端返回字段变更是否与前端消费端一致；
   - **代码洁癖**：无重复逻辑、无无关注释改动、影响范围可控。
3. **合并方式**：
   - 劳拉确认无阻塞意见（`Approve`）后，使用 `git merge --no-ff <branch>` 或 `Squash` 合入 `master` 并推送，随后清理已合并的远程/本地特性分支。开发方不自行合并。
