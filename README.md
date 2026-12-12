# dsh-sidebar-triptych

把 DeepSeek Harness 的左侧栏切成三段，每段一根可点的折叠条；外带工作区置顶（收藏）。会话标记未读只在没有原生 `sessionStatus` 的旧宿主（0.2）上由插件提供，0.3 交给宿主自己的未读：

![默认状态：功能区与状态区折叠，工作区展开](docs/sidebar-default.png)

| 段 | 对应 DOM | 你侧栏里的内容 |
|---|---|---|
| **功能区** | `nav._panelList`（折叠条是它的第一行） | 插件 / 自动化任务 / 上下文洞察 / 更多 |
| **工作区** | `div._regionArea`（折叠条是它的第一行） | 工作区 + 会话列表（**默认展开**） |
| **状态区** | `div._footerActions` | 工作区之下、底部「更多」之上的内容：余额卡 / 今日 / 峰谷条 / 番茄钟 / 远程控制 |

底部 `div._settingsArea`（那行「更多」+ 账号）**常驻最底下**，不参与折叠；品牌行与新会话按钮也保持常驻。

工作区展开时不额外占一条：折叠箭头直接并进宿主自己的「工作区」标题行右侧（`[class*="_sectionHeader"]`）；**整行都可以点**——点「工作区」标签或行内空白处就折叠，行里的搜索 / 视图选项 / 新建工作区按钮各做各的，鼠标悬停时整行给出和功能区一样的 hover 底色。收起后才换成一条独立的「工作区」折叠条。所以默认状态下侧栏只多两行（功能区 / 状态区），不会出现两个「工作区」。

宿主改版导致标题行找不到时，插件**不会**把自己唯一的入口藏起来：独立折叠条保留，工作区照样能收放。

![功能区展开](docs/sidebar-panels-open.png)
![工作区收起](docs/sidebar-workspace-collapsed.png)

## 默认与持久化

- 默认：**工作区展开，功能区与状态区折叠**。
- 状态存在 **Host 侧**：`$DSH_HOME/sidebar-triptych.json`（默认 `~/.dsh/sidebar-triptych.json`）。
- **跨设备同步**：任意设备点折叠 / 置顶 → POST 到 Host → Host 通过 SSE 推给所有在线浏览器，其它设备 1 秒内跟着变。新开的页面进来先 GET 一次，直接拿到当前状态。
- **只合并改动的那一段**：POST body 只带被改的部分（`{collapsed:{foot:false}}`、`{pin:{id,before}}`、`{unpin:{id}}`），Host 按字段合并。两台设备同时改不同的段时不会互相覆盖。
- 首帧用浏览器 `localStorage` 里的上一次状态（折叠 + 置顶列表）上色，避免「先按默认画一次再被服务器纠正」的闪烁；Host 仍是唯一权威，SSE / pull 一到就覆盖本地副本。
- 断线时先给出本地反馈，只有 Host 提交成功的操作才会持久化；SSE 断了每 20 秒 pull 一次收敛。取消收藏的还原任务一旦提交到 Host，就保留到排序成功，连接恢复或重新打开页面后可继续处理。

## 工作区置顶（收藏）

鼠标移到侧栏任一工作区行上，行尾会多出一枚星标；点一下收藏，再点取消。普通工作区列表把收藏排在最前，树形视图保留目录父子层级。

- 置顶列表与折叠状态存在同一份 Host 状态里（`pinned: [{ id, before }]`）；任意设备置顶 / 取消，其它设备通过 SSE 跟着变。
- 排序走宿主自己的 `workspaces.insertBefore`（工作区注册表顺序），**不是**手改 DOM 顺序：React 重渲染不会把顺序冲掉，工作区选择器等其它界面看到的也是同一顺序。
- 每项记一个 `before` 锚点 = 置顶那一刻在注册表里「紧跟其后的第一个未置顶工作区」；取消置顶时按它放回原位。锚点已被删除、或锚点本身后来也被置顶了，就放回末尾——注册表的置顶区永远只在最前。
- 取消收藏后，Host 将锚点保留为 `restoring: [{ id, before, token }]` 待还原任务；客户端排序成功后按 token 确认。临时错误会重试，不会丢掉锚点；重新收藏会取消该工作区的旧任务。排序任务串行执行，状态变化后旧计划失效。
- **树形视图保留目录父子关系**：收藏改变全局注册表顺序，子工作区仍显示在父工作区内部。插件按注册表快照判断收敛，不会为把子节点搬出父节点而反复发请求。普通工作区列表和工作区选择器显示注册表顺序。
- 最多新增到 **200 个收藏**，达到上限时拒绝新增并恢复 Host 状态；历史文件里已有的超限收藏会完整保留，可以取消后逐步降到上限内。待还原任务也以 200 个为限，满时保留原收藏并拒绝新的取消操作。
- 星标插在宿主工作区行的 `_rowActions` 里（`[data-row-key="workspace:<id>"]` 行内的 hover 按钮容器），沿用宿主自己的 hover / 触屏显隐；置顶后标题右侧另有一枚常显小星。
- 只接管侧栏工作区列表（`_regionArea` 内，排除搜索结果树）。宿主切成「一个列表」扁平视图时没有工作区行，也就没有星标。
- 置顶是**真的改注册表顺序**：卸载插件后顺序停在最后一次置顶 / 取消后的样子，插件不会自动还原。

## 会话标记未读（0.2 / 无原生能力的宿主）

DSH 0.3 的宿主自带 `sessionStatus` 阅读记录：侧栏行显示未读点，右键菜单 / 快捷键可标记，跨 Client 同步，打开可见会话后自动清除。**0.3 上插件不再注入自己的未读点、按钮或状态**：

- 不做任何自动迁移、删除或改写：旧状态文件里的 `unread` 列表和浏览器 localStorage 里的旧副本都静默保留，回退到 0.2 时仍可继续使用；0.3 上不会再写入新的未读数据。
- 0.3 Client 不注入未读 UI，也不 POST `unread` / `read`；显示、标记、跨 Client 同步和读取清除全部由原生 `sessionStatus` 负责。
- 原生服务不可用（被禁用 / 旧宿主 / 对象没有 `mark`）时，下面这套标记照常工作。
- 原生阅读记录的持久化由 Host 自己决定，插件不代管其生命周期。

以下行为只在没有原生 `sessionStatus` 时生效：

鼠标移到侧栏任一**会话行**上，行尾会多出一枚圆点按钮；点一下标记为未读，行首出现一枚实心圆点，再点行尾按钮取消。打开这个会话就算读过了，标记自动清除。

- 未读列表存在同一份 Host 状态里（`unread: [sessionId]`），跟着 SSE 同步：在 A 设备标记，B 设备的会话行几秒内也亮起来。
- 圆点画在行首那 16px 状态位的中心（宿主 `_slot` 所在的一格）。宿主自己显示「进行中 / 等待审批 / 完成未查看」的状态点时，两个点**叠着显示**，未读点不会把官方状态藏起来。已归档的行跟随宿主隐藏标记；新会话草稿占位行没有动作区，也就没有标记入口。
- **只有手动标记**：插件不猜「代理刚回完一轮」是不是未读；0.2 宿主自己的「完成未查看」状态点是另一套临时提示，打开会话即消失，与这份持久标记互不覆盖。0.3 没有第二套状态，原生未读是唯一来源。
- 打开会话的判定：在侧栏会话行上点击、或用 Enter / 空格激活该行。点行内动作区（菜单 / 置顶 / 未读按钮本身）不算打开，不会误清标记。搜索面板里的结果是另一套行，不参与标记。
- 行结构被 React 重渲染换掉时，行尾按钮由 `MutationObserver` 补回（另有 2 秒兜底 `sync()`）；圆点是行自身的伪元素，不受重渲染影响。卸载插件后标记留在状态文件里，不会自动清空。
- 窄条 rail（<96px）没有会话行，也就没有未读入口。

## 宿主侧 API

```
GET  /plugins/dsh-sidebar-triptych/state     -> { collapsed:{panels,region,foot}, pinned:[{id,before}], restoring:[{id,before,token}], unread:[id], rev, updatedAt }
POST /plugins/dsh-sidebar-triptych/state     <- { collapsed?, pin?:{id,before?}, unpin?:{id}, restored?:{id,token}, unread?:{id}, read?:{id} }（只合并给出的部分）
GET  /plugins/dsh-sidebar-triptych/events    -> SSE，event: state
```

`collapsed[key] === true` 表示该区折叠。`pinned` 中最近置顶的在前，`before === null` 表示置顶前它在末尾；收藏内部的实际顺序仍保留宿主手动拖动的结果。`restored` 只确认同一个 `{id,token}`，旧确认不会删除后来创建的还原任务。`unread` 按标记顺序保存会话 id，`unread:{id}` 幂等追加、`read:{id}` 幂等移除（移除未标记的 id 不报错）。这两个字段只为 0.2 兼容保留：0.3 Client 不读写它们，Host 也不自动迁移或清空旧数据。

**鉴权**：0.2 装配里，两个端点由 `connection.requestRejection()` 裁决（Host/Origin fence + 浏览器 cookie 认证）——没有有效会话 cookie 的请求拿到 `401`，跨源请求拿到 `403`。0.3 的 named route 会先由宿主完成认证，再把 Peer 作为 handler 的第三个参数传入；插件仍要求 `peer.principal.kind === 'owner'`，非 owner（例如未来的 viewer）拿到 `403`；没有 Peer 时退回 `connection.admit()` 并同样检查 owner。没有 `connection` 服务的装配（headless / 嵌入式，那种装配也没有浏览器页面）退回**严格同源**检查：没有 `Origin` 头的请求一律 `403`。

其它响应：不支持的方法 `405`（带 `Allow`），非法 JSON `400`，`pin` / `unpin` / `restored` / `unread` / `read` 的字段非法 `400`，收藏、待还原任务或未读列表达到上限 `409`，共享锁等待超时或写盘失败 `503`，请求体超过 8 KiB `413`（先把响应写出去再丢弃剩余请求体，不会把连接重置掉）。

状态文件原子写（临时文件 + rename，权限 `0600`）。各 Host 在同一文件的跨进程锁内读取最新状态、按字段合并再提交；其它实例的更改会被重新读取并通过 SSE 推送。失败的写入返回 `503`，不发布未保存状态、不推进 `rev`。旧版状态文件缺少 `pinned` / `restoring` 时自动补空数组。

## 安装

两条路**二选一**，别同时装：

```bash
# 1) 作为 profile bundle（推荐，长期使用）
dsh plugin --profile web add "file:/absolute/path/dsh-sidebar-triptych"

# 2) 运行时注入（不写 profile，可随时撤回；不要与上面的同时存在）
dsh> dev_inject_plugin /absolute/path/dsh-sidebar-triptych
```

同时装两份会让宿主侧对同一 `(exact, path)` 重复注册，而宿主对重复路由是**直接抛错**（不是覆盖）。

装完刷新页面（F5）即可看到折叠条；**Host 与 Client 需要一起更新**。本次修复增加了待还原确认协议，Host 代码需要在宿主重新装载后生效，Client 需要刷新页面。旧 Host 不认识新字段，无法提供持久化还原重试；仅刷新浏览器不能完成 Host 升级。

## 测试

```bash
scripts/test-browser.sh            # 宿主路由语义 + 浏览器 DOM 行为（需要 chromium）
scripts/test-browser.sh --no-dom   # 只跑宿主侧断言（不需要浏览器）
```

harness 用**真实的** `lib/index.js` 与 `lib/client.js`：宿主侧挂在最小的 `node:http` 上，浏览器侧按宿主构建产物还原 DOM 层级并运行 headless chromium。工作区服务桩分别维护注册表快照和 DOM 树，提供 `list.getSnapshot` / `subscribe` / `insertBefore`，可注入请求延迟与失败。

基础断言覆盖三段折叠、grid 布局、窄条、标题点击、重渲染补回、卸载清理、认证、413、字段级合并、私有落盘、SSE 和普通收藏还原。回归测试另外覆盖：

- 独立 Host 进程共享状态目录、并发合并、全局版本和跨实例 SSE，以及锁等待和故障恢复。
- 收藏 200/201 项边界、历史超限文件无损读取、待还原 token 确认和重启恢复。
- 嵌套树与注册表顺序不同、注册表订阅、迟到排序链失效、临时失败及刷新后的还原补偿。
- 409 后恢复权威状态、快速连续点击的 POST 顺序，以及卸载时在途请求和排序的回收。
- 未读标记往返（点击 → POST → 行首出现实心点且位置落在状态位范围内 → 打开会话清除）、行内动作区不误清、搜索树行不注入、宿主重渲染后标记仍在、归档行隐藏标记、草稿行没有入口、其它设备经 SSE 点亮。
- 0.3 原生 `sessionStatus`：自动读取旧 `unread` 列表时不调用原生 `mark`、不改写/删除旧数据和 localStorage 副本；原生模式下不注入未读 UI 且不发 `unread` / `read`，服务不可 mark 时回退旧路径。
- 身份闸门：0.3 handler 只接受 owner Peer（非 owner / 无 principal 拒绝），没有 Peer 时 `connection.admit()` 同样校验 owner，0.2 的 `requestRejection()` 仍优先于 `admit()`（不跳过 Host/Origin fence）。

浏览器成对回收：脚本退出（正常 / 失败 / Ctrl-C / 被 kill）都会杀掉本轮的 chromium 并删掉 profile，结束时打印 `leftover profiles=0 leftover processes=0`。

## 边界与已知限制

- 纯 DOM 增强：不注册 slot、不改 React 树；折叠靠 `<html>` 的 `data-dsh-tp-*` 属性 + 一条 `!important` 规则，React 重渲染不会把状态冲掉。
- 折叠条被重渲染删掉时由 `MutationObserver` 补回（rAF 去抖），另有 2 秒兜底 `sync()`。
- 侧栏收成 <96px 图标窄条时，三段强制展开，折叠条**与并进标题行的小箭头都隐藏**；此时点不到任何折叠入口，也就不会悄悄改掉你别的设备上的偏好。
- 依赖宿主侧栏的 **6 个** CSS Modules 类名后缀（不写死构建哈希）：
  | 后缀 | 用途 | 失配后果 |
  |---|---|---|
  | `_panelList` | 功能区锚点 | 功能区不折叠 |
  | `_regionArea` | 工作区锚点 | 工作区不折叠 |
  | `_footerActions` | 状态区锚点（只在 `_footArea` 内找） | 状态区不折叠 |
  | `_footArea` | 状态区容器 | 状态区不折叠 |
  | `_settingsArea` | 从「按位置收块」里排除设置行 | 折叠可能连设置行一起收 |
  | `_sectionHeader` | 工作区展开态的唯一折叠入口 | 自动退回独立折叠条（功能不受影响，只多一行） |

  失配时只是不出现折叠条或退回独立条，不会破坏页面。
- **折叠条插在容器内部，而不是容器的兄弟位置**：宿主 0.2.2-rc.3 起，侧栏滚动视口 `_scrollArea` 是 CSS grid，`_panelList`（第 2 行）与 `_regionArea`（第 4 行）的网格位置是写死的；插在它们前面的兄弟节点会被自动排进最左侧那条 **4px 装订线列**，折叠条只剩几像素宽、标签被压成 0 宽——dsh 0.2.2-rc.3 升级时正是这样把「功能区」变成了一个隐形小块。所以折叠条现在是 `_panelList` / `_regionArea` 的第一行，被折叠的是容器的**其余子节点**；状态区（`_footArea` 一直是 flex 列）仍用兄弟位置。宿主再次改布局时，回归断言（折叠条宽度 == 容器宽度、标签宽度 > 40px、折叠条到下一段的间距 = 宿主的 8px margin + 2px grid 间隔）会先失败。
- **三段是同一套行**：功能区 / 状态区的折叠条与宿主「工作区」标题行同度量——高 36px、左内边距 `var(--dsh-sidebar-row-padding,12px)`、右 1px、`color: label-tertiary`、`border-radius: var(--dsw-radius-md,12px)`、字号直接 `font: inherit`（不写死 px）。宿主改字号/间距时折叠条跟着走。`docs/*.png` 按当前版本重拍，里面的工作区与会话名是占位符（截图时替换过），实际界面以运行时为准。
- **未读（仅旧宿主）另依赖会话行的 `data-row-key="session:<id>"`、`_sessionRow` 与 `_rowActions`**：圆点是行自身的伪元素，宿主重渲染冲不掉，也不往状态位里塞节点；`_rowActions` 失配时没有标记按钮（已标记的会话仍能靠打开会话清除）。圆点位置按 `--dsh-sidebar-row-padding` / `--dsh-workspace-indent` 推算，宿主改行缩进方式时点会偏移几像素。0.3 不注入这些控件，只保留折叠与收藏对行结构的依赖。
- **置顶另依赖宿主 client 的 `workspaces` 服务**（`list.getSnapshot` / `list.subscribe` / `insertBefore`）与工作区行的 `data-row-key="workspace:<id>"` / `_rowActions`。拿不到完整服务时保留状态与标记、暂停排序并告警；行结构失配时星标不出现，折叠功能不受影响。
- 置顶的排序列是 Host 注册表顺序（所有客户端共用）。取消置顶按置顶时记下的 `before` 锚点还原；锚点所在工作区已被删除、或锚点后来也被置顶时，退回末尾，不是原像素位置。
- 扁平「一个列表」视图没有工作区行、窄条 rail 也不显示工作区行，这两种视图下没有置顶入口。
- 与其它「改同一批行」的插件（如 dsh-sidebar-fold / sections / panel-buttons）**不要同时开**。
- 状态自己落在 `$DSH_HOME/sidebar-triptych.json`，没有用宿主的 `ctx.storage`：保持零额外服务依赖，同机多个 profile 通过同一目录的票据互斥读改写并同步偏好。共享目录须为同一主机、同一 PID namespace 中的本地文件系统；不支持不同容器 PID namespace 或跨主机共享网络盘。票据只回收已退出进程的独立文件，活进程不会因等待时间过长被强行夺锁；等待超时返回 `503`。没有宿主侧的备份与 schema 迁移，JSON 用临时文件 + rename 原子提交。
- 删除 `dsh.plugin.json` 不是回归：当前宿主只读 `package.json` 的 `dsh.bundle.patch`、`dsh.client` 与 `exports["./client"]`，那份文件从来没人读。

## 卸载

- 正式安装：`dsh plugin --profile web remove dsh-sidebar-triptych`
- 运行时注入：`dev_uninject_plugin dsh-sidebar-triptych`

删除后状态文件 `~/.dsh/sidebar-triptych.json` 可留可删（留着下次装上还是同一套偏好）。

## License

MIT。
