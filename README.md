<div align="center">

# TCM-Next 社区版

**开源多代理协同中医研析工作台**  
*循传统四诊辨证之道 · 借古籍原文防幻觉 · 守本机隐私零上传之本*

[![License](https://img.shields.io/badge/License-AGPL--3.0%20%2B%20Commercial-1b645c?style=flat-square)](LICENSE)
[![Architecture](https://img.shields.io/badge/Architecture-3--Agent%20独立复核-9a6720?style=flat-square)](#工作原理三重-agent-制衡--本地数据底座)
[![Privacy](https://img.shields.io/badge/Privacy-本地%20SQLite%20·%20零健康数据上传-238636?style=flat-square)](#我们的坚持)
[![Stack](https://img.shields.io/badge/Stack-React%2018%20·%20FastAPI-1f6feb?style=flat-square)](docs/ARCHITECTURE.md)
[![Platform](https://img.shields.io/badge/Platform-Windows%20绿色包%20%2F%20源码-485460?style=flat-square)](#-3-分钟快速开始)

<br/>

[🌿 社区版快速上手](#-3-分钟快速开始) ·
[📝 更新日志](CHANGELOG.md) ·
[🏛️ 商业完整版](docs/COMMERCIAL.md) ·
[🌐 官方网站](https://tcm.prismos.org/) ·
[🧪 AIOS Lab](https://github.com/AIOS-Lab/TCM-Next-Community) ·
[🤝 联系作者](#-官方入口与联系作者)

</div>

---

## 🖥️ 明暗双色三栏工作台

专为日常中医研习与家庭辅助分析打造的「墨黛雅集」桌面工作台，支持深墨 / 素笺双主题一键切换，左中右三栏一屏闭环，上手零负担。

<p align="center">
  <img src="docs/assets/showcase-workbench-dual.png" alt="TCM-Next 墨黛雅集明暗双色三栏工作台" width="100%" />
</p>

---

## ✨ 右边栏：AI 辨证定性与方剂研析结果

不止给出结论，更把**辨证定性、核心病机、确立治法、君臣佐使、饮片炮制与煎服顺序、对症典籍出处及独立复核要点**完整呈现；底部支持「与 AI 研析化裁」自由讨论，最终签收权归属操作者。

<p align="center">
  <img src="docs/assets/showcase-right-result.png" alt="TCM-Next 右边栏 AI 辨证定性与方剂研析结果特写" width="100%" />
</p>

---

## 📚 左边栏：中医专科辨证目录（传统 × 现代亚健康）

内建一二级联动目录，兼顾**传统全科 10 大专科**与**现代常见亚健康调理**（睡眠情绪、疲劳状态、久坐盯屏熬夜等），病症名称参照现代中医权威标准体系核对，支持拼音首字母速查，底部常驻独立「危急重症」安全警示入口。

<p align="center">
  <img src="docs/assets/showcase-left-catalog.png" alt="TCM-Next 左边栏中医专科辨证目录一二级菜单" width="100%" />
</p>

---

## ⚙️ 工作原理：三重 Agent 制衡 × 本地数据底座

真实诉求与四诊经本机单端口编排，依次流经**采集 → 推理 → 独立复核**三重制衡，并依托本地古籍原文与 SQLite 账本完成防幻觉引证与归档，全部健康隐私不出本机。

<p align="center">
  <img src="docs/assets/architecture-3agent.png" alt="TCM-Next 三重 Agent 协同与本地数据底座架构图" width="100%" />
</p>

> 架构图由 QFlow 渲染生成，也可查看 [矢量原图 (SVG)](docs/assets/architecture-3agent.svg) 或阅读 [系统架构概览](docs/ARCHITECTURE.md)。

---

## 🛡️ 我们的坚持

- **传统中医思维，而非聊天套壳**：遵循四诊合参与理法方药路径，前置慢病/过敏/手术现代安全排查，兼顾传统辨证与现代安全底线。
- **三重 Agent 制衡 + 古籍原文防幻觉**：采集、推理、独立复核各司其职；先检索本地古籍原典再行拟方，复核席反向挑刺配伍禁忌与逻辑矛盾。
- **终审自由讨论，操作者握有签收权**：内置「与 AI 研析化裁」与独立「自由对话」双模式，讨论不暗中篡改原方，最终确认权 100% 归属操作者。
- **本地运行、零敏感信息收集的职业操守**：健康档案与四诊记录仅存本机单文件 SQLite，**零健康数据上传**；发模型前自动隔离过滤姓名与手机号，BYOK 直连您自备的 OpenAI 兼容端点，无第三方中转。

---

## 🚀 3 分钟快速开始

### 方式一：Windows 安装版（推荐新手）

1. 下载最新安装版（`*-win64-setup.exe`，当前最新为 `v0.1.1-1213.1`）：
   - **国内高速网盘（蓝奏云统一发布目录）**：[打开下载目录](https://prismos.lanzoub.com/b01gijqr5e)（提取码：`tcm`，进入后选择最新版本号对应的 `-win64-setup.exe`）
   - **官网下载页 / R2 直链**：[https://tcm.prismos.org/dl](https://tcm.prismos.org/dl)
   - **GitHub Releases**：[https://github.com/AIOS-Lab/TCM-Next-Community/releases](https://github.com/AIOS-Lab/TCM-Next-Community/releases)
2. 双击安装（采用当前用户目录安装，无需管理员权限；若 Windows SmartScreen 弹出未签名提示，点「更多信息」→「仍要运行」即可）；
3. 安装完成自动创建桌面图标与开始菜单入口，您的健康档案独立存放在 `%LOCALAPPDATA%\TCM-Next-Community\data`，后续升级重装不会丢失；
4. 点击桌面「TCM-Next 社区版」图标启动，将以**独立桌面应用窗口**运行，关闭窗口自动退出后台进程。

### 方式二：Windows 绿色免安装包（ZIP）

1. 下载最新免安装便携包（`*-win64.zip`，当前最新为 `v0.1.1-1213.1`）并解压至任意可写目录：
   - **国内高速网盘（蓝奏云统一发布目录）**：[打开下载目录](https://prismos.lanzoub.com/b01gijqr5e)（提取码：`tcm`，进入后选择最新版本号对应的 `-win64.zip`）
   - **官网下载页 / GitHub Releases**：[https://tcm.prismos.org/dl](https://tcm.prismos.org/dl) · [GitHub Releases](https://github.com/AIOS-Lab/TCM-Next-Community/releases)
2. 双击 `start_portable.bat`，浏览器自动打开本地工作台（`http://127.0.0.1:18000`），全部数据保存在解压目录同级 `./data/local.db`。

### 🤖 零基础代装：复制指令给本地 AI Agent 自动完成安装

如果您不熟悉下载、解压或创建桌面快捷方式，直接复制下面这段指令发给您电脑上的 **WorkBuddy / 豆包 / OpenClaw / Claude Code** 等本地 Agent，它会全程替您下载校验、完成安装并建好桌面图标：

```text
请帮我安装开源中医研析软件「TCM-Next 社区版」（Windows x64）：
1. 访问 https://github.com/AIOS-Lab/TCM-Next-Community/releases/latest（或 https://tcm.prismos.org/ ），优先下载最新的 Windows 安装包（*-win64-setup.exe）以及 SHA256SUMS.txt；如果网络受限无法下载安装版，则改下载免安装便携包（*-win64.zip）。
2. 核对下载文件的 SHA-256 校验值与 SHA256SUMS.txt 一致后：
   - 若为安装版（setup.exe），请运行静默或向导安装到当前用户目录（无需管理员权限），确保桌面已生成「TCM-Next 社区版」快捷方式；
   - 若为便携包（.zip），请解压到 %LOCALAPPDATA%\Programs\TCM-Next-Community，并在桌面为其中的 start_portable.bat 创建名为「TCM-Next 社区版」的快捷方式。
3. 启动程序并确认 http://127.0.0.1:18000/api/v1/system/health 返回正常，然后告诉我如何在浏览器中开始使用。
```

<details>
<summary><b>方式三：源码启动与扩展文档（点击展开）</b></summary>

准备 Python 3.12+ 与 Node.js，安装后端依赖并构建前端：

```sh
python -m pip install -r backend/requirements.txt
cd frontend
npm ci
npm run build
cd ..
python backend/run_server.py
```

Windows 也可直接双击 `start.bat`，类 Unix 系统运行 `sh start.sh`。

- [架构概览](docs/ARCHITECTURE.md) · [本地知识库扩展指南](docs/LOCAL_KB_GUIDE.md) · [PromptPack 定制指南](docs/PROMPT_PACK_GUIDE.md)
- 发版脱敏审计与绿色包构建：`python scripts/release_audit.py` / `python scripts/build_portable.py`

</details>

---

## 🏛️ 社区版与商业完整版

开源社区版面向个人与家庭免费开放，满足日常研习与自定义扩展需求；面向中医馆、诊所、专业团队或需要**全量真实数据底座与免 AGPL 商业授权**的用户，我们提供 **商业完整版**。

| 能力维度 | 开源社区版（AGPL-3.0） | 商业完整版（机构 / 诊所授权） |
| :--- | :--- | :--- |
| **适用场景与档案** | 个人与家庭研习（单机最多 8 份活跃档案） | 中医馆、诊所与多诊室协同（档案数量无上限） |
| **古籍与方剂底座** | 5 部公版原典（2,000+ 条）+ 本地 JSONL 扩展 | **701 部**历代古籍底座 + **33,800 首**规范化方剂库 |
| **中成药应急替代** | 基础结构支持（可自行扩展） | **7,505 条**规范化中成药库 + 治法/药味重叠应急替代引擎 |
| **三席策略与许可** | 开放式声明骨架包 · AGPL-3.0 开源许可 | 深度精调三席策略包 · 商业授权（免 AGPL 传染）与专属支持 |

> 👉 了解真实数据库规模、中成药结构化样例与授权详情，请查看独立说明：**[TCM-Next 商业完整版介绍（docs/COMMERCIAL.md）](docs/COMMERCIAL.md)**

---

## 🤝 官方入口与联系作者

<table>
  <tr>
    <td>
      <p><strong>TCM-Next · AIOS Lab 开源出品</strong></p>
      <ul>
        <li>✉️ <strong>作者邮箱</strong>：<a href="mailto:shadow@aliyun.com">shadow@aliyun.com</a></li>
        <li>📧 <strong>项目邮箱</strong>：<a href="mailto:tcm@prismos.org">tcm@prismos.org</a></li>
        <li>🌐 <strong>官方网站</strong>：<a href="https://tcm.prismos.org/">https://tcm.prismos.org/</a></li>
        <li>🧪 <strong>AIOS Lab</strong>：<a href="https://github.com/AIOS-Lab/TCM-Next-Community">https://github.com/AIOS-Lab/TCM-Next-Community</a></li>
      </ul>
      <p>欢迎扫码添加作者个人微信（备注 <strong>「TCM-Next」</strong> 快速通过），反馈建议、交流中医 AI 研习或咨询商业完整版授权。</p>
    </td>
    <td align="center" width="168">
      <img src="docs/assets/contact-wechat-qr.jpg" width="136" alt="作者个人微信二维码" /><br/>
      <sub>微信扫码联系作者</sub>
    </td>
  </tr>
</table>

---

## ⚖️ 许可与免责声明

- **双重许可**：本项目采用 **AGPL-3.0 + 商业双许可**，详见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
- **非医疗诊疗声明**：本软件仅用于传统中医辅助学习与研析，不构成医疗诊断、处方建议或临床诊疗决策。最终确认签收权归属操作者；身体不适或遇急重症时，请及时前往正规医疗机构就诊。

<details>
<summary>隐私与匿名运行统计说明（默认零健康数据上传，可一键关闭）</summary>

<br/>

匿名统计默认启用，身份仅为本机 SQLite `meta_info` 中保存的纯随机 UUID v4，不采集硬件序列号、用户名或主机名。首次成功发送 `install`，此后每天最多一次 `launch`，仅含随机标识、事件、版本、社区版标记、系统、架构与运行方式。可通过设置页开关或调用 `PATCH /api/v1/system/cloud/telemetry` 提交 `{"telemetry_enabled": false}` 一键关闭；也可通过 `cloud.enabled=false` 或环境变量 `TCM_COMMUNITY_CLOUD_ENABLED=false` 关闭全部云端访问。心跳不包含健康档案、四诊记录、研析结果、API Key 或原始 IP。用户主动调用第三方模型时，请求直连自行配置的平台，请另行审阅对应服务商隐私条款。完整条款见 [NOTICE.md](NOTICE.md)。

</details>
