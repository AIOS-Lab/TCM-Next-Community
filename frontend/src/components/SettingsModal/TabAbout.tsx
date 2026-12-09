import { TelemetryPreferences } from './TabPreferences';
export default function TabAbout() {
  return <div className="settings-tab-pane">
    <p><a href="https://tcm.prismos.org/" target="_blank" rel="noopener noreferrer">官方网站</a>{' · '}<a href="https://github.com/AIOS-Lab/TCM-Next-Community" target="_blank" rel="noopener noreferrer">开源代码</a></p>
    <TelemetryPreferences />
    <div className="settings-section"><div className="settings-section-title">系统信息与产品定位</div><div className="settings-card"><strong>TCM-Next 社区版</strong><p>传统中医学习与辅助分析系统。</p></div></div>
    <div className="settings-section"><div className="settings-section-title">免责声明</div><div className="settings-card">本系统用于传统中医学习与辅助分析，不是医疗诊疗工具。生成结果仅供参考，由操作者自行判断并确认。</div></div>
    <div className="settings-section"><div className="settings-section-title">社区版与商业版</div>
      <table><thead><tr><th>项目</th><th>社区版</th><th>商业版</th></tr></thead><tbody>
        <tr><td>适用场景</td><td>个人与家庭学习</td><td>机构与诊所</td></tr>
        <tr><td>许可</td><td>AGPL-3.0 开源许可</td><td>商业许可</td></tr>
        <tr><td>档案上限</td><td>8 份</td><td>无上限</td></tr>
        <tr><td>模型配置</td><td>自备密钥，费用自理</td><td>依商业服务约定</td></tr>
      </tbody></table>
      <p>商业版说明仅供了解，不影响继续使用社区版。</p>
      <p><a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">阅读 AGPL-3.0 许可</a></p>
    </div>
  </div>;
}
