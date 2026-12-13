# 参与 TCM-Next 社区版

欢迎提交可复现的问题、界面改进、测试和有出处的知识条目。讨论具体功能时，请说明使用场景与期望结果。报告可能涉及隐私或安全的问题，请先阅读[安全报告指南](SECURITY.md)。

## 提交问题

使用[问题反馈表](https://github.com/AIOS-Lab/TCM-Next-Community/issues/new/choose)，附上系统、版本、安装方式和最短复现步骤。只使用内置案例或虚构内容。不要附带真实健康档案、模型密钥、身份信息、完整日志或数据库。

## 从源码验证

建议在全新工作目录使用 Python 3.12 和 Node.js 22。先在仓库根目录创建并激活独立 Python 虚拟环境，再执行以下命令。Windows 可在 PowerShell 中运行。

```powershell
python -m pip install -r backend/requirements.txt pytest==9.0.3 jsonschema==4.26.0
python scripts/release_audit.py --target .
Set-Location frontend
npm ci
npm test
npm run build
Set-Location ../backend
$env:TCM_COMMUNITY_CLOUD_ENABLED = 'false'
python -m pytest -q tests/test_m1_sqlite_storage.py tests/test_m2_kb_and_prompt_pack.py tests/test_m3_quota_and_resilience.py tests/test_m4_hosting_and_audit.py
Remove-Item Env:TCM_COMMUNITY_CLOUD_ENABLED
python -m pytest -q tests/test_v01_cloud_resilience.py
Set-Location ..
```

[持续集成](.github/workflows/ci.yml)执行前端测试、类型检查与构建，后端覆盖社区版存储、知识库、提示词、档案配额、请求重试、单端口托管、发布审计和云同步。云同步测试使用模拟传输，需单独运行以免被全局离线开关短路。其他模块请补跑对应测试。复核界面时请从内置案例开始，记录实际操作结果。

## 提交改动

- 从 `main` 创建分支，每次合并请求聚焦一个问题，写清影响范围、验证结果和未测事项。
- 提交知识条目时，请注明原典、章节、版本与使用权。区分引文和推断，保留否定语境。新增安全规则或剂量逻辑需有对应的回归用例。
- 逐项检查差异，排除本机运行配置、真实档案、无权分发的材料和构建产物。使用虚构数据截图，界面变更请提供前后对比。
- 讨论时聚焦可复现的行为和证据，尊重不同背景的参与者。提交前请阅读[开源许可](LICENSE)和[使用说明](NOTICE.md)。

## 维护者构建

在 `main` 上手动运行 [Windows 构建与来源证明](.github/workflows/windows-build.yml)，输入不带 `v` 的版本号。测试构建请使用明确的预发行后缀。流程生成安装版、便携包和校验清单，下载构建产物后按[核验说明](SECURITY.md)检查。构建产物保留 7 天。该流程不创建发行版，也不更新官网下载文件。
