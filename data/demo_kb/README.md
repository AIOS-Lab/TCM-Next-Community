# 伤寒金匮公版演示库

`classics_shanghan_jingui.jsonl` 收录《伤寒论》《金匮要略》25 条古籍原文节选；不含现代出版社点校、注释、译文或商业知识库内容。标点为阅读方便所加，篇章名用于定位；不同古本存在文字差异。本库是小规模检索演示，不是完整校勘本，也不提供诊断、剂量或治疗建议。`formula_name` 和 `keywords` 是自写检索字段；苓桂术甘汤、麻杏石甘汤等使用常见简称，原文保留原方名。

`contraindications_basic.json` 提供十八反、十九畏常见规则的结构化示例，包含常用药名扩展。它们用于确定性配伍警示，不代替专业审核。规则文件不存在或格式无效时引擎使用内置规则；无效文件的原因可从 `load_errors` 查看。

## 导入自己的本地知识包

在仓库根目录自行创建 `data/custom_kb/`，放入 UTF-8 编码的 `*.jsonl` 文件，每行一个对象，例如：

```json
{"id":"my-classic-001","source":"自有合法来源","chapter":"篇章","original_text":"有权使用的原文内容","keywords":["检索词"],"formula_name":"方名"}
```

`id`、`source`、`chapter`、`original_text`、`formula_name` 必须是非空字符串，`keywords` 是字符串数组。请使用唯一 id 并自行确认使用权。重启后端或重新构造 `LocalKnowledgeEngine` 即可加载，无需生成磁盘数据库；缺失自定义目录时正常使用演示库。构造参数 `demo_kb_dir`、`custom_kb_dir` 可覆盖目录。无效 JSONL 行会跳过，原因记录在 `load_errors`。

搜索在内存 SQLite FTS5 上使用中文 bigram，返回原文、来源、篇章和带行号的本地文件 URI。可选中成药目录与别名文件不随演示库提供，缺失时返回空结果。
