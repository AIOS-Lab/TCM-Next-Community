# TCM-Next 社区版（TCM-Next-Community）

**开源多代理协同中医研析工作台**  
Open-Source Multi-Agent TCM Analysis Workbench · Community Edition of TCM-Next

TCM-Next 社区版面向个人与家庭，提供古籍检索、信息整理和多视角辅助学习与研析。最终确认签收权归属操作者。

## 核心特性

- 桌面三栏工作台，集中整理资料、查看研析过程与复核结果。
- 采集、推理、复核三代理协同制衡，形成由操作者确认的研析闭环。
- 单文件 SQLite 存储，使用 WAL 模式，无需另行部署数据库服务。
- 《伤寒论》《金匮要略》公版演示库，支持以本地 JSONL 和 FTS5 扩展检索。
- 声明式 PromptPack 插件机制，按角色和任务组织文本模板。
- 个人/家庭单机最多 8 份活动档案。
- 云端同步零个人健康数据上传，仅包含可一键关闭的匿名随机标识安装/运行统计。使用模型时，相关请求会发送至操作者自行配置的服务商。

## 架构

```mermaid
flowchart LR
    Browser[浏览器三栏工作台] --> API[FastAPI<br/>127.0.0.1:18000]
    API --> O[Orchestrator 编排]
    O --> A[采集代理]
    O --> B[推理代理]
    O --> C[复核代理]
    O --> DB[(SQLite local.db)]
    O --> KB[FTS5 内存索引<br/>demo_kb + 本地扩展]
    O --> P[声明式 PromptPack]
```

## 快速开始

### 方式一：Windows 绿色免安装目录包

1. 下载 Windows 绿色目录包并解压到可写目录。
2. 双击 `start_portable.bat`，在浏览器中确认免责声明。
3. 配置 OpenAI 兼容服务的 API 地址、模型与 API Key，测试连接成功后即可使用。密钥和服务费用由使用者自行管理。

### 方式二：源码启动

准备 Python 3.12、Node.js 和 npm，在仓库根目录安装依赖并构建前端：

```sh
python -m pip install -r backend/requirements.txt
cd frontend
npm ci
npm run build
cd ..
```

Windows 双击 `start.bat`，或在类 Unix 系统运行 `sh start.sh`。也可在仓库根目录手动运行：

```sh
python backend/run_server.py
```

默认访问 <http://127.0.0.1:18000>，首次使用时确认免责声明并配置模型服务。

### 构建绿色包与发版脱敏自检

在 Windows x64 环境安装上述依赖及 PyInstaller，然后在仓库根目录执行：

```sh
python scripts/release_audit.py
python scripts/build_portable.py
```

构建脚本会构建前端，并在打包前及暂存目录上运行审计；产物默认位于 `dist/`，附带文件校验摘要。发布前应检查审计结果与包内容，确保未包含本地数据、密钥或其他不应公开的资料。

## 版本能力对比

| 能力 | 开源社区版 | 商业完整版 |
| --- | --- | --- |
| 三栏工作台 | 支持 | 支持 |
| 三代理闭环 | 采集、推理、复核 | 采集、推理、复核 |
| 存储层 | 本地 SQLite | OpenViking |
| 知识底座 | 《伤寒金匮》公版样例与本地扩展 | 全量清洗校验库 |
| PromptPack | 社区声明式骨架 | 商业精调包 |
| 档案与使用场景 | 单机个人/家庭 8 份活动档案 | 多诊室协同，无档案数量上限 |

## 文档

- [架构概览](docs/ARCHITECTURE.md)
- [PromptPack 指南](docs/PROMPT_PACK_GUIDE.md)
- [本地知识库指南](docs/LOCAL_KB_GUIDE.md)

## 许可与免责声明

项目采用 **AGPL-3.0 + 商业双许可**，详见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。

本软件仅用于辅助学习与研析，不构成医疗诊断、处方建议或临床诊疗决策。最终确认签收权归属操作者；身体不适或遇到紧急情况时，请及时寻求正规医疗机构帮助。

匿名统计默认启用，身份为本机 SQLite meta_info 中保存的纯随机 UUID v4，不采集硬件序列号、用户名或主机名。首次成功发送 install，此后每天最多一次 launch，仅含随机标识、事件、版本、社区版标记、系统、架构与运行方式。可调用 PATCH /api/v1/system/cloud/telemetry，提交 {"telemetry_enabled": false} 一键关闭，开关持久化并即时生效；也可在 cloud.telemetry_enabled 中禁用。cloud.enabled=false 或环境变量 TCM_COMMUNITY_CLOUD_ENABLED=false 可关闭全部云端访问。云端元数据仅用于版本、公告和供应商目录，断网回退本地缓存与内置底稿。心跳不包含健康档案、四诊记录、研析结果、API Key 或原始 IP；边缘服务可按网络连接地域聚合统计，客户端无法自行验证服务端保存策略。用户主动调用第三方模型时，相关请求发送至自行配置的平台，应另行审阅其隐私条款。
