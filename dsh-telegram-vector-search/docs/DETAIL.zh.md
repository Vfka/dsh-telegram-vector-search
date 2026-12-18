![聊天消息汇集到存档并用放大镜搜索](preview.svg)

# Telegram Vector Search

将 Telegram Desktop JSON 导出导入本地 SQLite + LanceDB 存档。消息被分块并通过
OpenAI 兼容的嵌入 API（默认 OpenRouter 和 `qwen/qwen3-embedding-8b`）生成嵌入，
支持语义检索、关键词检索（SQLite FTS5）和精确片段检索。搜索已在 Host 服务中实现，
并通过三个只读智能体工具提供给智能体（`tg_archive_list_chats`、
`tg_archive_search`、`tg_archive_context`）。设置分区负责导入和维护。

## 使用

1. 打开 **设置 → Telegram 存档**。
2. 填写 OpenRouter（或其他 OpenAI 兼容提供商）的 API 密钥并保存嵌入设置。
   **检查**会用一次查询验证已保存的端点。
3. 选择 Telegram 导出 JSON、导出中的聊天，然后点击 **开始导入**。分区会显示
   进度和取消按钮。
4. 管理已导入聊天：从新导出更新、重新嵌入、重建向量索引或删除聊天。
5. 让智能体搜索存档。它用 `tg_archive_list_chats` 列出聊天，用
   `tg_archive_search` 搜索，用 `tg_archive_context` 打开消息及其上下文和回复链。

## 限制

- 仅嵌入消息文本，不下载媒体文件。
- API 密钥保存在 DSH credentials 中，不会写入配置。
- 目前没有页面内搜索框；智能体可通过 `tg_archive_*` 工具检索。
- 非常大的导出会在内存中解析（`JSON.parse`）；尚未实现流式解析器。
- 任务保存在内存中，DSH 重启后不会恢复；重复导入是幂等的。
