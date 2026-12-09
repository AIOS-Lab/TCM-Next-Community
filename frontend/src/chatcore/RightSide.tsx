import React from 'react';
import { BookMarked, FlaskConical, ShieldAlert, CheckCircle2, Info } from 'lucide-react';
import { useChatCoreStore } from './store';
import type { ChatArtifact } from './types';
import { highlightTextSegment } from './tcmHighlight';

function projectClassicContent(content: string): string {
  return content
    .replace(/\\x/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export default function RightSide() {
  const artifacts = useChatCoreStore((s) => s.artifacts);

  return (
    <aside className="chatcore-right-side" data-testid="chatcore-right-side">
      <div className="chatcore-right-header">
        <BookMarked size={15} color="var(--accent)" />
        <span>循证典籍与方药辨析栏</span>
      </div>

      <div className="chatcore-artifacts-list" data-testid="artifacts-list">
        <div
          data-testid="chatcore-stage-banner"
          style={{
            padding: 'var(--s-2) var(--s-3)',
            backgroundColor: 'var(--bg-sunken)',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--border)',
            fontSize: 'var(--fs-11)',
            color: 'var(--text-secondary)',
            lineHeight: 1.5,
          }}
        >
          <div style={{ fontWeight: 600, color: 'var(--text)', marginBottom: 2 }}>
            参考资料说明
          </div>
          <div>
            独立展示服务端已核验的经典原文条文与标准方剂参考。所有内容均为研讨建议，不自动写入健康档案。
          </div>
        </div>

        {artifacts.length === 0 ? (
          <div
            data-testid="empty-artifacts-hint"
            style={{
              padding: 'var(--s-4)',
              textAlign: 'center',
              color: 'var(--text-muted)',
              fontSize: 'var(--fs-12)',
            }}
          >
            <Info size={18} style={{ marginBottom: 4, opacity: 0.6 }} />
            <div>当对话引用古籍条文或涉及具体方剂时，此处将自动呈现已核验的原文卡与方药辨析卡。</div>
          </div>
        ) : (
          artifacts.map((art: ChatArtifact) => {
            if (art.artifact_type === 'classic_reference') {
              return (
                <div
                  key={art.artifact_id}
                  className="chatcore-card"
                  data-testid="artifact-card-classic"
                >
                  <div className="chatcore-card-title">
                    <span>《{art.title}》原文条文</span>
                    <span className="chatcore-ref-tag">
                      <CheckCircle2 size={10} color="var(--accent)" />
                      <span>已核验</span>
                    </span>
                  </div>
                  <div className="chatcore-card-source">
                    篇章：{art.locator?.section || '正文'} · 原文已核对
                  </div>
                  <div className="chatcore-card-body" data-testid="classic-display-projection">
                    {highlightTextSegment(projectClassicContent(art.content), `classic-${art.artifact_id}`)}
                  </div>
                  <details className="chatcore-evidence-details">
                    <summary>查看证据定位</summary>
                    <div>来源：{art.title || '经典资料'}</div>

                  </details>
                </div>
              );
            }

            if (art.artifact_type === 'formula_reference') {
              return (
                <div
                  key={art.artifact_id}
                  className="chatcore-card"
                  data-testid="artifact-card-formula"
                >
                  <div className="chatcore-card-title">
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <FlaskConical size={13} color="var(--accent)" />
                      <span>{art.formula_name}（方剂参考）</span>
                    </span>
                    <span className="chatcore-ref-tag">标准方剂库</span>
                  </div>
                  <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-muted)' }}>
                    出处：{art.source_name}
                  </div>
                  <div className="chatcore-card-body">
                    <div>组成：{highlightTextSegment(art.composition_text || '', `comp-${art.artifact_id}`)}</div>
                    {art.indication_text && (
                      <div style={{ marginTop: 4 }}>
                        主治：{highlightTextSegment(art.indication_text, `ind-${art.artifact_id}`)}
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            if (art.artifact_type === 'prescription_candidate') {
              const isBlocked = art.display_status === 'blocked';
              const hasWarning = art.display_status === 'with_warning';
              return (
                <div
                  key={art.artifact_id}
                  className="chatcore-card"
                  data-testid="artifact-card-candidate"
                  style={{
                    borderColor: isBlocked ? 'var(--danger)' : hasWarning ? 'var(--warning-border)' : 'var(--accent-border)',
                  }}
                >
                  <div className="chatcore-card-title">
                    <span>{art.candidate?.formula_name || '候选方药辨析'}</span>
                    <span className="chatcore-ref-tag">
                      <ShieldAlert size={10} />
                      <span>{isBlocked ? '审验阻断' : hasWarning ? '请先阅读配伍警示' : '已审验参考'}</span>
                    </span>
                  </div>
                  {!isBlocked && Boolean(art.candidate?.herbs?.length) && (
                    <ul className="chatcore-card-body">{art.candidate.herbs!.map((herb, index) => (
                      <li key={index}>{herb.name}{herb.dose_gram != null ? ` ${herb.dose_gram} 克` : herb.source_dose_text ? ` ${herb.source_dose_text}` : ''}</li>
                    ))}</ul>
                  )}
                  {art.review?.opinion && (
                    <div className="chatcore-card-body" role={hasWarning ? 'alert' : undefined}>{art.review.opinion}</div>
                  )}
                </div>
              );
            }

            return null;
          })
        )}
      </div>
    </aside>
  );
}
