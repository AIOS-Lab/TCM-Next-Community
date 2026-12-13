# 安全报告与下载核验

## 如何私下报告

发现可能导致健康资料、模型密钥或其他个人信息暴露的问题，请使用 [GitHub 私密安全报告](https://github.com/AIOS-Lab/TCM-Next-Community/security/advisories/new)。无法使用该入口时，可发邮件至 [tcm@prismos.org](mailto:tcm@prismos.org)，主题注明「TCM-Next 安全报告」。请勿在公开问题区贴出敏感材料。

请说明受影响的版本、安装方式、操作系统、观察到的现象和可能影响。只使用虚构数据，移除档案、姓名、联系方式、凭据、个人路径与服务商账户信息。请勿提交数据库、完整日志或本机配置文件。

维护者优先核对最新社区版。旧版本反馈请注明版本号。一般安装与界面问题可使用[公开问题区](https://github.com/AIOS-Lab/TCM-Next-Community/issues)。有紧急健康问题请及时就医。

## 验证 Windows 安装包与便携包

从[同一版本的发布页](https://github.com/AIOS-Lab/TCM-Next-Community/releases/latest)下载文件及 `SHA256SUMS.txt`。在下载目录打开 PowerShell，按实际文件名执行下列命令。文件名、版本和对应校验值应同时一致。校验失败请勿运行。

```powershell
Get-FileHash -LiteralPath '.\实际文件名.exe' -Algorithm SHA256
```

校验值用于比对文件内容。若该文件由本仓库的 [Windows 构建流程](https://github.com/AIOS-Lab/TCM-Next-Community/actions/workflows/windows-build.yml)生成并有对应的 GitHub 构建来源证明，还可以使用 GitHub CLI 核验。把文件名换成实际下载的 `.exe` 或 `.zip` 文件名。

```powershell
gh attestation verify '.\实际文件名.exe' --repo AIOS-Lab/TCM-Next-Community --signer-workflow AIOS-Lab/TCM-Next-Community/.github/workflows/windows-build.yml
```

来源证明关联文件摘要、构建流程和源码提交。旧版不追溯补签。来源证明、自动测试和静态检查均不能保证软件没有缺陷，也不能用于证明医疗效果。构建来源证明与 Windows 发布者数字签名是两种独立机制。

## 数据流向

健康档案默认保存在本机。使用远程模型时，症状、相关病史和其他研析所需信息会发往所选模型服务。请不要在自由文本中输入可识别身份的信息。安装与启动统计可单独关闭，详见[隐私说明](NOTICE.md)。
