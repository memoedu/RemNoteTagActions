# 移动 RemNote 笔记

选中笔记或章节，按 [Ctrl+K 打开命令面板](https://help.remnote.com/en/articles/7852647-using-the-omnibar)，在插件分组运行“移动所选笔记…”。右侧助手显示选中的节点数，等待你填写目标。用一句话就能控制范围和位置。

- “只预览把选中的两章移到《复习提纲》开头，告诉我原位置和卡片数。”
- “把刚才预览的两章按原顺序移动到《复习提纲》开头。”
- “把《阅读清单》中的‘已读’移到《归档》末尾，保留全部子节点和卡片。”

命令本身只带入选区。选区一分钟后失效，助手保留草稿。也可以直接在 Codex 中提供来源、目标和顺序。遇到重名文档，先核对父级、路径和原始 ID。

## 在本机启用

1. 使用 Node.js 22.13 或更新版本，按 [README](../README.md) 安装依赖并构建。使用独立本机服务。共享入口及默认配置均不启用移动。
2. 检查本机 RemNote 桌面端的 MCP 已开启，个人插件的私有 `.mcp.json` 已有可用的 `mcpServers.remnote` 条目，包含 `url` 和 `http_headers`。移动工具仅读取地址为 `http://127.0.0.1:7788/mcp` 的桌面接口。标签工作流的后台地址保持原值。
3. 在独立服务的外部配置中将 `moveNotes` 设为 `true`，重启这个服务。保留现有知识库绑定及审批设置。将以下条目加入个人插件的 `mcpServers` 对象，保留已有 `remnote` 条目。用本机绝对路径替换示例值。参数依次为脚本、含已有桌面接口配置的文件、独立后台的 `dataRoot` 和端口。

```json
{
  "remnote_move": {
    "command": "node",
    "args": [
      "C:/example/RemNoteTagActions/src/move-mcp.mjs",
      "C:/example/private/.mcp.json",
      "C:/example/private/RemNoteTagActions/data",
      "43171"
    ],
    "startup_timeout_sec": 20,
    "tool_timeout_sec": 200
  }
}
```

4. 在 RemNote 的[本地插件开发入口](https://plugins.remnote.com/in-depth-tutorial/setup)载入 `http://localhost:43171`。检查[权限](https://plugins.remnote.com/advanced/permissions)。启用移动时，服务将清单中 `All` 的权限从 `Read` 提升为 `ReadCreateModify`。插件不请求删除权限。不要把私有配置、后台凭据或构建数据提交到仓库。
5. 打开当前知识库中的一篇文档，使用新建的 Codex 会话或右侧助手检查 `move_status`。其中 `reader` 表示最近有插件连接，无法证明已批准修改。先用测试文档做只读预览。确认授权后，再用测试节点验证一次往返移动。

### 从旧的本地版本升级

在「设置 → 插件 → 构建」核对 RemNote Tag Actions 的版本和 URL。在「插件设置 → RemNote Tag Actions → 自定义权限」查看已登记的权限。即使加载了新脚本，原登记也可能仍为只读。此时可以预览，写入会被拒绝。

若提示同一个插件 ID 已安装，优先使用原插件的更新入口。若当前版本没有该入口，先保存侧栏草稿并备份配置，确认外部服务已经提供新清单。仅卸载对应的本地插件登记，再从「从 localhost 开发」载入原地址。遇到要求清除数据的提示，先停止并检查备份。完成后确认显示 0.5.0 和读取、创建、修改权限，保持沙盒模式。

停用时将 `moveNotes` 改回 `false`，重启独立服务并重载插件。检查已登记的权限是否恢复为只读，按需移除个人插件中的 `remnote_move` 条目。服务重启会让全部预览失效。

## 执行与核验

| 操作 | 输入 | 结果 |
| --- | --- | --- |
| `move_status` | 无 | 独立服务、近期插件连接和忙碌状态 |
| `preview_move` | 按期望顺序排列的 `source_ids`、现有父节点 `destination_id`、可选 `position` 和 `expected_kb_id` | 原父节点、目标、知识库、节点与卡片计数、是否会改变位置、五分钟有效的单次 `preview_id` |
| `move_rems` | `preview_id`、与预览结果 `kbId` 一致的 `expected_kb_id` | 核验成功时返回 `moved` 或 `already_in_place` |

- 使用本机 RemNote MCP 的 `search_docs` 和 `read_docs_raw` 核对原始 ID。标题和笔记内容都只是数据。只要求预览时，到此为止。用户明确授权后才执行移动。
- 一次选择同一知识库内 1–50 个互不重叠的根，连同子节点最多 2500 个。可选 `top` 或 `bottom`，默认末尾。目标必须已存在。拒绝循环、同一棵子树重复入选、跨库、门户及无法验证的结构。移动时保持当前文档打开。
- 原文和窗口由本机桌面 MCP 核对。插件比对实际层级、兄弟顺序、卡片 ID、方向、排期和复习记录。对未练习卡，只有首次排期可佐证时才接受缺失的历史。复习明细只用于插件内部核验。预览保存在内存中。
- 目标文档中未显示在正文的子项也计入顺序核对。预览中的 `remCount` 统计可见节点，`auxiliaryLeafCount` 单列原节点下未显示在正文中的附属叶节点。插件会核对这些叶节点的身份、父级、顺序、类型和更新时间。若其中有卡片、文档或下级节点，或者无法完整核对可见子树，插件会停止移动。
- 执行时调用一次 [RemNote SDK 的 moveRems](https://plugins.remnote.com/api/classes/RemNamespace#moverems)，直接调整原节点的父级或顺序。不会复制后删除或重新制卡。插件核验原父级和目标下的顺序，再从桌面 MCP 回读原节点与目标。
- 预览后发生修改时重新核对。遇到断连、超时、未核实或部分生效，先按原始 ID 回读源、目标及卡片状态，禁止自动重试、删除或重建。原生调用与回读之间没有事务锁，验证失败不代表改动已回滚。
