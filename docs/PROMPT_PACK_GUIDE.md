# PromptPack 指南

PromptPack 以声明式文本组织共同底座、代理角色和任务提示，供中医研析工作台进行辅助学习与研析。最终确认签收权归属操作者。

## 目录结构

默认包位于 `data/prompt_packs/community-standard/`：

```text
community-standard/
  manifest.json
  common_base.md
  roles/
    collector.md
    reasoning.md
    reviewer.md
  actions/
    intake_questions.md
    reasoning.md
    review.md
```

可复制该目录并改名为自己的包；目录名、`pack_id` 和配置中的活动包名必须一致。

## manifest.json

以下示例使用包内相对路径：

```json
{
  "pack_id": "my-pack",
  "name": "我的研析提示词包",
  "version": "1.0.0",
  "schema_version": "1",
  "edition": "community",
  "description": "用于辅助学习与研析的文本模板",
  "common_base": "common_base.md",
  "routes": {
    "intake": {"role": "roles/collector.md", "action": "actions/intake_questions.md"},
    "reasoning": {"role": "roles/reasoning.md", "action": "actions/reasoning.md"},
    "review": {"role": "roles/reviewer.md", "action": "actions/review.md"}
  },
  "review_policy": {
    "max_corrections": 1,
    "critical_unchecked_kinds": ["dose_unit", "compatibility", "toxicity", "missing_condition"]
  }
}
```

`pack_id`、`version` 和 `schema_version` 必须为非空字符串，当前仅支持 `schema_version` 为字符串 `"1"`。`routes` 必须包含 `intake`、`reasoning`、`review`，每项提供 `role` 和 `action` 文本路径。`common_base` 未指定时默认为 `common_base.md`。`name`、`edition` 和 `description` 用于描述包。复核策略省略时使用内置默认值；显式设置时须符合上述一次修正及关键检查类别约束。

## 安全校验

包只加载声明式 `.md`、`.txt` 或 `.json` 文本，不执行脚本；文件必须存在、非空且为合法 UTF-8。包名只允许字母、数字、下划线和连字符，且以字母或数字开头。路径解析后必须留在包目录内，包括符号链接解析后的目标，防止路径穿越。加载时计算内容摘要并生成工作流快照；配置或文件校验失败会显式报错，不静默切回旧模板。提示词内容仍须由操作者审阅，文本校验不保证模型输出正确。

## 切换活动包

1. 在 `data/prompt_packs/` 下创建包目录，完善清单和所有引用的文本文件。
2. 如果尚无 `config/app_config.json`，以 `config/app_config.example.json` 为基础创建；已有配置则保留其余设置。
3. 将配置中的 `prompts.active_pack` 改成新目录名，例如：

   ```json
   "prompts": {
     "packs_dir": "data/prompt_packs",
     "active_pack": "my-pack"
   }
   ```

4. 重启服务并检查工作流是否正常加载；若报提示词配置错误，检查包名、清单、策略和文件路径。
