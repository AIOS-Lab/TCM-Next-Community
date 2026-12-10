import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { TelemetryPreferences } from './TabPreferences';
import wechatQrImg from '../../assets/contact-wechat-qr.jpg';

export default function TabAbout() {
  return (
    <div className="settings-tab-pane">
      <div className="settings-section">
        <div className="settings-section-title">
          <span>系统信息与产品定位</span>
          <span style={{ fontSize: 12 }}>
            <a href="https://tcm.prismos.org/" target="_blank" rel="noopener noreferrer">官方网站</a>
            {' · '}
            <a href="https://github.com/AIOS-Lab/TCM-Next-Community" target="_blank" rel="noopener noreferrer">开源代码</a>
          </span>
        </div>
        <div className="settings-card">
          <strong>TCM-Next 社区版</strong>
          <p style={{ margin: '6px 0 0', fontSize: 13 }}>传统中医学习与辅助分析系统。</p>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title"><span>免责声明</span></div>
        <div className="settings-card" style={{ fontSize: 13, lineHeight: 1.6 }}>
          本系统用于传统中医学习与辅助分析，不是医疗诊疗工具。生成结果仅供参考，由操作者自行判断并确认；如遇急重症请立即就医。
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title"><span>隐私与数据安全守护</span></div>
        <div className="settings-card" style={{ fontSize: 13, lineHeight: 1.6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <ShieldCheck size={15} color="var(--accent)" />
            <strong>档案数据零上传与本地物理隔离</strong>
          </div>
          <div>• 健康档案与四诊记录仅保存在本机单文件 SQLite，不上传任何云端服务器；</div>
          <div>• 档案姓名与手机号在发送给模型前已做隔离过滤；</div>
          <div>• 模型请求直连您自备的 OpenAI 兼容端点，无第三方中转。</div>
        </div>
      </div>

      <TelemetryPreferences />

      <div className="settings-section">
        <div className="settings-section-title"><span>社区版与商业版</span></div>
        <div className="settings-card">
          <table style={{ width: '100%', fontSize: 12.5, borderCollapse: 'collapse', lineHeight: 1.55 }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <th align="left" style={{ padding: '6px 8px 6px 0', width: '18%' }}>对比维度</th>
                <th align="left" style={{ padding: '6px 8px', width: '41%' }}>社区版（AGPL-3.0 开源免费）</th>
                <th align="left" style={{ padding: '6px 0 6px 8px', width: '41%' }}>商业版（机构 / 诊所授权）</th>
              </tr>
            </thead>
            <tbody>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <td style={{ padding: '6px 8px 6px 0', color: 'var(--text-muted)' }}>适用场景</td>
                <td style={{ padding: '6px 8px' }}>个人与家庭中医学习、日常辅助研析</td>
                <td style={{ padding: '6px 0 6px 8px' }}>中医馆、诊所及专业团队协同工作台</td>
              </tr>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <td style={{ padding: '6px 8px 6px 0', color: 'var(--text-muted)' }}>档案与存储</td>
                <td style={{ padding: '6px 8px' }}>单机 SQLite，支持 8 份活跃档案</td>
                <td style={{ padding: '6px 0 6px 8px' }}>档案数量无上限，支持机构级数据治理</td>
              </tr>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <td style={{ padding: '6px 8px 6px 0', color: 'var(--text-muted)' }}>中医知识底座</td>
                <td style={{ padding: '6px 8px' }}>内置 5 部公版原典（2,000+ 条）+ 基础十八反十九畏，支持自备 JSONL 扩展</td>
                <td style={{ padding: '6px 0 6px 8px' }}>全量规范化方剂库、历代古籍全文图谱、中成药伴生检索与深度禁忌规则</td>
              </tr>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <td style={{ padding: '6px 8px 6px 0', color: 'var(--text-muted)' }}>三席提示词包</td>
                <td style={{ padding: '6px 8px' }}>开放式 <code>community-standard</code> 骨架包，支持自由定制</td>
                <td style={{ padding: '6px 0 6px 8px' }}>临床深度精调三席辨证与高阶独立复核策略包</td>
              </tr>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <td style={{ padding: '6px 8px 6px 0', color: 'var(--text-muted)' }}>模型与接入</td>
                <td style={{ padding: '6px 8px' }}>自备任意 OpenAI 兼容 API 密钥（BYOK），费用自理</td>
                <td style={{ padding: '6px 0 6px 8px' }}>支持私有化模型网关集成与多席路由定制</td>
              </tr>
              <tr>
                <td style={{ padding: '6px 8px 6px 0', color: 'var(--text-muted)' }}>交付与支持</td>
                <td style={{ padding: '6px 8px' }}>AGPL-3.0 开源许可，社区交流支持</td>
                <td style={{ padding: '6px 0 6px 8px' }}>商业许可（免 AGPL 开源传染）、机构打印导出与专属技术支持</td>
              </tr>
            </tbody>
          </table>
          <div
            style={{
              marginTop: 12,
              paddingTop: 10,
              borderTop: '1px solid var(--border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 16,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ fontSize: 12.5, lineHeight: 1.75, flex: '1 1 260px' }}>
              <div>
                <strong>反馈交流与商业授权联络</strong>
              </div>
              <div>
                联系邮箱：<a href="mailto:tcm@prismos.org">tcm@prismos.org</a>
              </div>
              <div>
                版本与文档：<a href="https://tcm.prismos.org/" target="_blank" rel="noopener noreferrer">https://tcm.prismos.org/</a>
              </div>
              <div style={{ color: 'var(--text-muted)', marginTop: 4 }}>
                右侧扫码添加作者微信（备注「TCM-Next」可快速通过，欢迎反馈问题或咨询商业授权）·{' '}
                <a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                  阅读 AGPL-3.0 许可
                </a>
              </div>
            </div>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 4,
                padding: 6,
                borderRadius: 8,
                background: '#ffffff',
                border: '1px solid var(--border)',
                flexShrink: 0,
              }}
            >
              <img
                src={wechatQrImg}
                alt="作者微信二维码（扫码反馈与商业联络）"
                style={{ width: 112, height: 'auto', display: 'block', borderRadius: 4 }}
              />
              <span style={{ fontSize: 11, color: '#334155' }}>微信扫码联系作者</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
