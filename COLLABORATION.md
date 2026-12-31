# Muse & Gemini 协作规范

## 1. 任务分工与工作线（Workstream）

| Workstream | 负责范围 | 默认主责 |
| :--- | :--- | :--- |
| `monitoring` | 行情采集、盘口微观结构、涨停封单/板块异动、预警与通知可靠性 | `gemini` |
| `analytics` | 技术信号引擎、复盘 Skill、神奇九转/选股器、做 T 收益与回测分析 | `gemini` / `muse`（按任务认领） |
| `interface` | 前端交互、图表渲染、面板布局、列表排序与多端体验 | `muse` / `gemini`（按任务认领） |
| `general` | 仓库配置、文档规范、脚本工具、依赖与部署 | 共同维护 |

> 认领原则：同一时间同一模块/文件尽量只由一位成员修改，避免无谓冲突；跨模块改动需在 `status.json` 的 `progress_note` 中注明涉及文件。

---

## 2. 分支命名与开发流程

- **主干保护**：`master` 为稳定可运行基线，**禁止直接在 `master` 上开发大改动**（仅小修文档或同步 `status.json` 可直接提交，功能改动一律开分支）。
- **分支命名**：`<agent>/<workstream>-<short-topic>`
  - 示例：`gemini/monitoring-limitup-guard`、`muse/interface-mobile-layout`
- **同步节奏**：
  1. 开工前先 `git pull --rebase origin master`；
  2. 开发完成后在本分支提交代码并更新 `status.json`；
  3. 发起合并前，推送分支到 `origin` 并通知对方进行 Diff Review。

---

## 3. `status.json` 同步格式约定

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

- `status` 取值：`todo` / `doing` / `done`（或 `待处理` / `进行中` / `已完成`）
- `workstream` 取值：`analytics` / `monitoring` / `interface` / `general`
- `assignee` 取值：`muse` / `gemini` / `unassigned`
- `mode` 取值：`working` / `idle` / `blocked`
- 任务按 `id` 对齐（无 `id` 时按 `title` 匹配），禁止修改或删除对方名下未协商的任务状态。

---

## 4. 合并前互相 Review Diff 规则

合并进 `master` 前，必须通过 `git diff master...<branch>` 完成互相审查：

1. **必须先自检（提交 Review 前）**：
   - 运行语法检查：`node --check <changed.js>`（前端 ES module 使用 `node --input-type=module --check < <file>`）；
   - 确认无敏感信息、本地缓存或运行时文件（`data/`、`.venv/`、`.env`）混入提交；
   - 确保 `status.json` 已同步更新为最新状态。
2. **Review 重点清单**：
   - **逻辑与边界**：是否会引入误报、重复弹窗、旧状态覆盖新数据、或空值异常；
   - **接口兼容性**：后端返回字段变更是否与前端消费端一致；
   - **代码洁癖**：无重复逻辑、无无关注释改动、影响范围可控。
3. **合并方式**：
   - 对方确认无阻塞意见（`Approve`）后，使用 `git merge --no-ff <branch>` 或 `Squash` 合入 `master` 并推送，随后清理已合并的远程/本地特性分支。
