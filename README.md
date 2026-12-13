<div align="center">

# TCM-Next 社区版

**传统中医与 AI 协同的中医辅助分析软件**

[![最新发行版][release-badge]](https://github.com/AIOS-Lab/TCM-Next-Community/releases/latest) [![开源许可][license-badge]](LICENSE) [![Windows x64][windows-badge]](https://tcm.prismos.org/dl) [![社区版永久免费][free-badge]](https://tcm.prismos.org/) [![LINUX DO 社区友链][linux-do-badge]](https://linux.do/)

[![Python 3.12][python-badge]](backend/requirements.txt) [![TypeScript][ts-badge]](frontend/tsconfig.json) [![React 18][react-badge]](frontend/package.json) [![FastAPI][fastapi-badge]](backend/app/main.py) [![SQLite 本地存档][storage-badge]](docs/ARCHITECTURE.md)

[![三席协作][seats-badge]](docs/assets/architecture-3agent.png) [![自备模型][model-badge]](https://tcm.prismos.org/#privacy) [![SHA-256 文件校验][checksum-badge]](SECURITY.md) [![持续集成][ci-badge]](https://github.com/AIOS-Lab/TCM-Next-Community/actions/workflows/ci.yml) [![CodeQL 工作流运行状态][codeql-badge]](https://github.com/AIOS-Lab/TCM-Next-Community/actions/workflows/github-code-scanning/codeql)

社区版永久免费　·　健康档案默认保存在本机

[免费下载 Windows 版](https://tcm.prismos.org/dl)　·　[产品官网](https://tcm.prismos.org/)　·　[商业版与机构定制](https://tcm.prismos.org/commercial)　·　[更新日志](CHANGELOG.md)　·　[AIOS Lab](https://github.com/AIOS-Lab)

</div>

[release-badge]: https://img.shields.io/github/v/release/AIOS-Lab/TCM-Next-Community?style=flat-square&logo=github&label=Release&color=10665a
[license-badge]: https://img.shields.io/github/license/AIOS-Lab/TCM-Next-Community?style=flat-square&label=License&color=10665a
[windows-badge]: https://img.shields.io/badge/Windows-x64-1677bf?style=flat-square
[free-badge]: https://img.shields.io/badge/Free-Forever-218355?style=flat-square
[python-badge]: https://img.shields.io/badge/Python-3.12-3776ab?style=flat-square&logo=python&logoColor=white
[ts-badge]: https://img.shields.io/badge/TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white
[react-badge]: https://img.shields.io/badge/React-18-20232a?style=flat-square&logo=react
[fastapi-badge]: https://img.shields.io/badge/FastAPI-00897b?style=flat-square&logo=fastapi&logoColor=white
[storage-badge]: https://img.shields.io/badge/SQLite-Local-24688e?style=flat-square&logo=sqlite&logoColor=white
[seats-badge]: https://img.shields.io/badge/AI-3%20Agents-7952b3?style=flat-square
[model-badge]: https://img.shields.io/badge/Model-BYOK-7357b5?style=flat-square
[checksum-badge]: https://img.shields.io/badge/Checksum-SHA--256-218355?style=flat-square
[ci-badge]: https://github.com/AIOS-Lab/TCM-Next-Community/actions/workflows/ci.yml/badge.svg?branch=main
[codeql-badge]: https://github.com/AIOS-Lab/TCM-Next-Community/actions/workflows/github-code-scanning/codeql/badge.svg?branch=main
[linux-do-badge]: https://img.shields.io/badge/LINUX%20DO-%E7%A4%BE%E5%8C%BA-ffb321?style=flat-square&labelColor=222222&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI%2BPGNpcmNsZSBjeD0iMTYiIGN5PSIxNiIgcj0iMTYiIGZpbGw9IndoaXRlIi8%2BPHBhdGggZmlsbD0iIzExMSIgZD0iTTIgMTFhMTUgMTUgMCAwIDEgMjggMFoiLz48cGF0aCBmaWxsPSIjZmZiMzIxIiBkPSJNMiAyMWExNSAxNSAwIDAgMCAyOCAwWiIvPjwvc3ZnPg%3D%3D

TCM-Next 按传统中医辨证思路整理症状、分析证候与病机，并说明治法和方剂配伍依据。你可以对照古籍原文，查看独立复核意见，再围绕选方理由继续追问。内置经典案例可离线体验，完整智能研析需自行配置模型服务，第三方服务可能收费。

![深墨与素笺双主题下的三栏工作台](docs/assets/showcase-workbench-dual.png)

## 同样是发热，为什么参考方剂不同？

<table>
<tr><th width="50%">发热怕冷，身痛无汗</th><th width="50%">发热怕风，微微汗出</th></tr>
<tr>
<td valign="top">“身上酸疼得厉害，后脑勺连着脖子这块僵僵的不舒服，烧起来也没汗。”</td>
<td valign="top">内置经典案例记录了恶风、发热、自汗、头痛、鼻鸣与干呕。可对照《伤寒论》研习桂枝汤的方证依据。</td>
</tr>
<tr>
<td valign="top"><a href="docs/assets/gegentang.webp"><img src="docs/assets/gegentang-detail.webp" width="100%" alt="葛根汤参考方及黄色复核提示，点击查看完整历史研析"></a></td>
<td valign="top"><a href="docs/assets/guizhitang.webp"><img src="docs/assets/guizhitang-detail.webp" width="100%" alt="桂枝汤内置案例的原文、配伍与复核结果，点击查看完整长图"></a></td>
</tr>
<tr><td><a href="docs/assets/gegentang.webp">查看葛根汤研析与复核全文</a></td><td><a href="docs/assets/guizhitang.webp">查看桂枝汤经典案例全文</a></td></tr>
</table>

两张图均截自客户端右栏。[在官网逐项查看](https://tcm.prismos.org/#cases)辨证依据、配伍、煎服方法、方解与复核意见。第一例保留了需要当日线下评估的提示。发热伴明显颈项强直、剧烈头痛或意识改变时，应立即就医。案例仅供研习，请勿照方自行用药。

## 从日常描述进入辨证目录

| 现代调理 | 传统病症 |
| --- | --- |
| 熬夜后睡不着、久盯屏幕眼睛干涩、伏案后颈肩不适 | 从外感、脾胃等专科进入，按咳嗽、鼻鼽等病名查阅 |
| [查看现代调理目录原图](docs/assets/entries-modern.webp) | [查看传统病症目录原图](docs/assets/entries-traditional.webp) |

[![工作台左侧的专科与病症目录](docs/assets/showcase-left-catalog.png)](https://tcm.prismos.org/#catalog)

## 如何核对一份研析结果

1. **采集**　整理诉求与补充信息，由操作者核对事实。
2. **推理**　给出证候、病机、治法和参考方剂，说明选方与配伍理由。可回查的原文和模型推断需要分别判断。
3. **独立复核**　核对配伍禁忌、风险和前后矛盾。遇到分歧，可以选择「与 AI 研析化裁」继续讨论，由操作者决定是否采纳并保存。

也可以在「自由对话」中比较方证，讨论改变某个条件是否会影响原判断。讨论内容默认不写入健康档案。

<details>
<summary><strong>查看三席协作与本地存储架构图</strong></summary>

[![采集、推理、独立复核与档案存储](docs/assets/architecture-3agent.png)](docs/assets/architecture-3agent.svg)

[系统架构概览](docs/ARCHITECTURE.md) · [知识库扩展](docs/LOCAL_KB_GUIDE.md) · [提示词包定制](docs/PROMPT_PACK_GUIDE.md)

</details>

## 安装与首次体验

从[官方下载页](https://tcm.prismos.org/dl)获取安装包和 SHA-256 校验值。也可使用 [GitHub 最新发行版](https://github.com/AIOS-Lab/TCM-Next-Community/releases/latest) 或 [蓝奏云发布目录](https://prismos.lanzoub.com/b01gijqr5e)（提取码 `tcm`）。安装前请核对文件名和校验值。

- **Windows 64 位安装版**　选择 `*-win64-setup.exe`，按提示安装后从桌面启动。个人数据默认位于 `%LOCALAPPDATA%\TCM-Next-Community\data`。
- **Windows 64 位便携版**　选择 `*-win64.zip`，解压至可写目录，双击 `start_portable.bat`。数据保存在便携目录的 `data` 下。升级前建议关闭程序并备份整个数据目录。

首次打开可先查看桂枝汤案例，无需录入个人资料。需要智能研析时，在设置中填写自选的 OpenAI 兼容服务地址、模型名称和密钥，测试连接后再开始。

<details>
<summary><strong>复制给本地 AI 助手的安装指令</strong></summary>

```text
请在我的 Windows 64 位电脑上安装 TCM-Next 社区版。
从 https://tcm.prismos.org/dl 获取最新安装版和对应的 SHA-256 校验值。
如官网下载不可用，改用 https://github.com/AIOS-Lab/TCM-Next-Community/releases/latest 的文件和 SHA256SUMS.txt。
校验不一致时停止。保留已有档案和设置，按当前用户安装，确认桌面快捷方式可用。
如需改用便携版，解压到独立可写目录，使用 start_portable.bat 启动。
启动后检查 http://127.0.0.1:18000/api/v1/system/health，并打开内置经典案例，不提交个人资料。
```

</details>

<details>
<summary><strong>从源码运行</strong></summary>

准备 Python 3.12+ 和 Node.js，在仓库根目录执行以下命令。

```sh
python -m pip install -r backend/requirements.txt
cd frontend
npm ci
npm run build
cd ..
python backend/run_server.py
```

也可在 Windows 运行 `start.bat`，在类 Unix 系统运行 `sh start.sh`。发布审计与便携包构建分别使用 `python scripts/release_audit.py` 和 `python scripts/build_portable.py`。

</details>

## 数据与隐私

- **健康档案**　档案与历史研析默认保存在本机 SQLite 数据库中。内置案例与本地古籍查阅无需连接模型服务。
- **远程研析**　使用远程模型时，系统会过滤档案姓名、电话等指定字段，症状、相关病史及其他研析所需内容会发送至你选择的服务商。请勿在自由文本中输入身份信息。
- **运行统计**　安装与启动统计默认开启，可在设置中关闭。统计包含随机标识、事件、版本和运行环境，不包含健康档案正文、研析结果或模型密钥。关闭统计不会停止你主动发起的模型请求。详见 [NOTICE.md](NOTICE.md)。

## 选择版本

| | 社区版 | 商业版 |
| --- | --- | --- |
| 使用场景 | 个人与家庭研习，默认 8 份活跃档案 | 诊所病例研析、院校教学与团队研讨 |
| 古籍与方剂 | 公版原文与本地条文扩展 | 701 部医籍，33,800 首规范化方剂 |
| 中成药 | 保留比对功能，需自备相应资料 | 7,505 条记录，可核对替代候选及重复药味 |
| 许可与服务 | 永久免费，遵循 AGPL-3.0 | 可另行约定定制打印、私有化部署和闭源集成授权 |

商业版数据统计截至 2026-12-13。[查看商业版说明](docs/COMMERCIAL.md) · [预约演示与授权咨询](https://tcm.prismos.org/commercial#contact) · [反馈问题](https://github.com/AIOS-Lab/TCM-Next-Community/issues) · [联系项目组](mailto:tcm@prismos.org)

## 参与项目与安全反馈

[贡献指南](CONTRIBUTING.md) · [报告软件问题](https://github.com/AIOS-Lab/TCM-Next-Community/issues/new/choose) · [私密安全报告](https://github.com/AIOS-Lab/TCM-Next-Community/security/advisories/new) · [下载校验与构建来源](SECURITY.md)

公开讨论请使用虚构案例。请勿上传个人健康档案、密钥或完整配置。上方持续集成与 CodeQL 徽标反映对应工作流的运行状态，具体检查范围请点击查看。

本项目采用 [AGPL-3.0](LICENSE) 与商业双许可。软件仅供传统中医学习与辅助研析，不能代替执业医师的诊断或处方决策。详见[许可与使用说明](NOTICE.md)。
