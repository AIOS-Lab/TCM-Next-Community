import React, { useState, useMemo, useEffect, useRef, useLayoutEffect, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Search, X, ShieldAlert, Lock, ArrowLeft } from 'lucide-react';
import {
  ALL_ENTRY_GROUPS,
  diseasesOf,
  countOf,
  SAFETY_GROUP_ID,
  type DiseaseEntry,
  pinyinInitialsOf,
} from './diseaseCatalog';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

interface SecondaryDrawerProps {
  groupId: string | null;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
}

/**
 * 拼音首字母匹配（R3-4 §5.4）。
 *
 * 旧实现是一张约 40 字的硬编码映射表，只能命中表中出现过的字，
 * 生僻字（痹 / 鼽 / 疕 / 癃 / 瘿）一律检索不到，属「界面声明支持、底层失效」。
 * 现改为 pinyin-pro 真实计算，并对多音字取该词的完整首字母串集合。
 */
function matchesInitials(query: string, entry: DiseaseEntry): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  // 全拼/汉字直接匹配由调用方处理；此处只负责首字母串
  if (!/^[a-z]+$/.test(q)) return false;
  return pinyinInitialsOf(entry).some((initials) => initials.includes(q));
}

function matchPinyinOrChinese(query: string, text: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return text.toLowerCase().includes(q);
}

export default function SecondaryDrawer({ groupId, onClose, anchorRef }: SecondaryDrawerProps) {
  const [query, setQuery] = useState('');
  const [geometry, setGeometry] = useState<{ left: number; top: number; height: number; width: number } | null>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  const setAnchor = useWorkbenchStore((s) => s.setAnchor);
  const currentAnchor = useWorkbenchStore((s) => s.anchor);
  const step = useWorkbenchStore((s) => s.step);
  const setStep = useWorkbenchStore((s) => s.setStep);
  const recordSelection = useWorkbenchStore((s) => s.recordSelection);
  // 就地提示：Step > 1 拒绝改写锚点 / 危急重症触发前门检查 / 查看历史记录时只读
  const [lockedNotice, setLockedNotice] = useState(false);
  const [recordNotice, setRecordNotice] = useState(false);
  const [safetyNotice, setSafetyNotice] = useState(false);

  const group = useMemo(() => {
    return ALL_ENTRY_GROUPS.find((g) => g.groupId === groupId);
  }, [groupId]);

  const allDiseases = useMemo(() => {
    if (!groupId) return [];
    return diseasesOf(groupId);
  }, [groupId]);

  const totalCount = useMemo(() => {
    if (!groupId) return 0;
    return countOf(groupId);
  }, [groupId]);

  const filtered = useMemo(() => {
    if (!query.trim()) return allDiseases;
    return allDiseases.filter(
      (d) =>
        matchesInitials(query, d) ||
        matchPinyinOrChinese(query, d.plainLabel) ||
        (d.tcmLabel ? matchPinyinOrChinese(query, d.tcmLabel) : false) ||
        d.aliases.some((a) => matchPinyinOrChinese(query, a))
    );
  }, [allDiseases, query]);

  // 视口浮层：脱离左栏滚动容器，避免二级抽屉被 46vh 档案区或左栏横向滚动裁切。
  useLayoutEffect(() => {
    if (!groupId) return;
    const update = () => {
      const rect = anchorRef?.current?.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1440;
      const viewportHeight = window.innerHeight || 900;
      const width = Math.min(394, Math.max(280, viewportWidth - (rect?.right ?? 0) - 18));
      const left = Math.max(0, Math.min((rect?.right ?? 0) + 6, viewportWidth - width - 6));
      setGeometry({
        left,
        top: Math.max(0, rect?.top ?? 0),
        height: Math.max(240, Math.min(rect?.height ?? viewportHeight - 70, viewportHeight - (rect?.top ?? 0) - 6)),
        width,
      });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [groupId, anchorRef]);

  // 点击外部自动关闭
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (drawerRef.current && !drawerRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    if (groupId) {
      document.addEventListener('mousedown', handleOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleOutside);
    };
  }, [groupId, onClose]);

  // ESC 键关闭
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  // 切换分组时清空搜索词并清理上一条就地提示
  useEffect(() => {
    setQuery('');
    setLockedNotice(false);
    setRecordNotice(false);
    setSafetyNotice(false);
  }, [groupId]);

  // 退出查看引用后，旧的只读提示不应继续留在抽屉里。
  useEffect(() => {
    if (!recordSelection) setRecordNotice(false);
  }, [recordSelection]);

  if (!groupId || !group) return null;

  const isSafety = groupId === SAFETY_GROUP_ID;
  /** Step 1 之外一律只读：菜单可看，锚点不可就地改写（SPEC §2.2 双层守卫之 UI 层） */
  const isLocked = step > 1;

  const handleSelect = (item: Pick<DiseaseEntry, 'diseaseId' | 'plainLabel' | 'tcmLabel'>) => {
    useWorkbenchStore.getState().openLeftSection('catalog');
    // 危急重症：全阶段触发前门安全检查，绝不改写普通病症锚点
    if (isSafety) {
      setSafetyNotice(true);
      return;
    }
    // 查看历史记录是只读参考：允许浏览目录，但不得改写当前分析的病症。
    if (recordSelection) {
      setRecordNotice(true);
      return;
    }
    if (isLocked) {
      setLockedNotice(true);
      return;
    }
    const ok = setAnchor({
      diseaseId: item.diseaseId,
      groupId: groupId,
      plainLabel: item.plainLabel,
      tcmLabel: item.tcmLabel,
    });
    // Store 层守卫同样可能拒绝（如并发下已进入 Step 2），拒绝时就地提示而非静默
    if (!ok) {
      setLockedNotice(true);
      return;
    }
    onClose();
  };

  return createPortal(
    <div
      ref={drawerRef}
      data-testid="secondary-drawer"
      className="drawer wb-secondary-drawer"
      style={{
        top: geometry?.top ?? 0,
        left: geometry?.left ?? 6,
        width: geometry?.width ?? 394,
        height: geometry?.height ?? 'calc(100vh - 70px)',
      }}
    >
      {/* 头部标题与清点统计 */}
      <div
        style={{
          padding: 'var(--s-4) var(--s-5)',
          borderBottom: '0.5px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: isSafety ? 'var(--danger-soft)' : 'var(--bg-elevated)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)' }}>
          {isSafety && <ShieldAlert size={16} color="var(--danger)" />}
          <span style={{ fontWeight: 600, fontSize: 'var(--fs-14)', color: isSafety ? 'var(--danger)' : 'var(--text)' }}>
            {group.label}
          </span>
          <span
            style={{
              fontSize: 'var(--fs-11)',
              color: 'var(--text-muted)',
              padding: '1px 6px',
              borderRadius: 'var(--r-xs)',
              backgroundColor: 'var(--bg-sunken)',
            }}
          >
            本类共 {totalCount} 项
          </span>
          {isLocked && !isSafety && (
            <span
              data-testid="drawer-readonly-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                fontSize: 'var(--fs-11)',
                color: 'var(--warning)',
                padding: '1px 6px',
                borderRadius: 'var(--r-xs)',
                backgroundColor: 'var(--warning-soft)',
                border: '1px solid var(--warning-border)',
                fontWeight: 600,
              }}
              title="可浏览检索，但不可就地改写当前病症语境"
            >
              <Lock size={11} /> 只读浏览
            </span>
          )}
        </div>
        <button
          onClick={onClose}
          style={{
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            color: 'var(--text-muted)',
            padding: '4px',
            borderRadius: 'var(--r-xs)',
          }}
          title="关闭抽屉 (Esc)"
        >
          <X size={16} />
        </button>
      </div>

      {/* 检索栏 */}
      <div style={{ padding: 'var(--s-3) var(--s-5)', borderBottom: '0.5px solid var(--border-subtle)' }}>
        <div className="secondary-drawer-search">
          <Search size={14} color="var(--text-muted)" />
          <input
            type="text"
            placeholder="拼音首字母 / 汉字快速筛选（如 ks / 咳嗽）"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          {query && (
            <button
              onClick={() => setQuery('')}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0 }}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* 就地提示：查看历史记录时目录可浏览，但不得改写本次分析病症 */}
      {!isSafety && (
        <button type="button" className="btn btn-sm" onClick={() => handleSelect({
          diseaseId: groupId,
          plainLabel: group.label,
          tcmLabel: '',
        })}>选择「{group.label}」</button>
      )}
      {recordNotice && (
        <div
          role="alert"
          data-testid="record-anchor-lock-notice"
          style={{
            margin: 'var(--s-3) var(--s-5)',
            padding: 'var(--s-4)',
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--warning-soft)',
            border: '1px solid var(--warning-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--s-3)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)', color: 'var(--warning)', fontWeight: 700, fontSize: 'var(--fs-13)' }}>
            <Lock size={15} />
            <span>正在查看历史记录</span>
          </div>
          <div style={{ fontSize: 'var(--fs-12)', lineHeight: 1.6, color: 'var(--text-secondary)' }}>
            历史记录是只读参考，不能改写本次分析的病症。需要重新选择病症时，请先返回当前分析现场。
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--s-3)' }}>
            <button
              type="button"
              data-testid="record-anchor-lock-dismiss"
              onClick={() => setRecordNotice(false)}
              style={{
                padding: '5px 12px',
                borderRadius: 'var(--r-sm)',
                border: '0.5px solid var(--border)',
                backgroundColor: 'transparent',
                color: 'var(--text)',
                cursor: 'pointer',
                fontSize: 'var(--fs-12)',
              }}
            >
              继续浏览
            </button>
            <button
              type="button"
              data-testid="record-anchor-lock-exit"
              onClick={() => {
                setRecordNotice(false);
                useWorkbenchStore.getState().closeProfileRecord();
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 'var(--s-2)',
                padding: '5px 12px',
                borderRadius: 'var(--r-sm)',
                border: 'none',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-inverse)',
                fontWeight: 600,
                cursor: 'pointer',
                fontSize: 'var(--fs-12)',
              }}
            >
              <ArrowLeft size={13} /> 返回原现场
            </button>
          </div>
        </div>
      )}

      {/* 就地提示：Step > 1 拒绝改写锚点，给出返回第一步的正向路径 */}
      {lockedNotice && (
        <div
          role="alert"
          data-testid="anchor-lock-notice"
          style={{
            margin: 'var(--s-3) var(--s-5)',
            padding: 'var(--s-4)',
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--warning-soft)',
            border: '1px solid var(--warning-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--s-3)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)', color: 'var(--warning)', fontWeight: 700, fontSize: 'var(--fs-13)' }}>
            <Lock size={15} />
            <span>当前四诊工作面已锁定</span>
          </div>
          <div style={{ fontSize: 'var(--fs-12)', lineHeight: 1.6, color: 'var(--text-secondary)' }}>
            四诊深化内容依据第一步的病症与自述生成。如需更换病症，请返回第一步重新装配。
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--s-3)' }}>
            <button
              type="button"
              data-testid="anchor-lock-dismiss"
              onClick={() => setLockedNotice(false)}
              style={{
                padding: '5px 12px',
                borderRadius: 'var(--r-sm)',
                border: '0.5px solid var(--border)',
                backgroundColor: 'transparent',
                color: 'var(--text)',
                cursor: 'pointer',
                fontSize: 'var(--fs-12)',
              }}
            >
              暂不更改
            </button>
            <button
              type="button"
              data-testid="anchor-lock-back"
              onClick={() => {
                setLockedNotice(false);
                setStep(1);
                onClose();
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 'var(--s-2)',
                padding: '5px 12px',
                borderRadius: 'var(--r-sm)',
                border: 'none',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-inverse)',
                fontWeight: 600,
                cursor: 'pointer',
                fontSize: 'var(--fs-12)',
              }}
            >
              <ArrowLeft size={13} /> 返回第一步修改
            </button>
          </div>
        </div>
      )}

      {/* 就地提示：危急重症触发前门安全检查，不改写锚点 */}
      {safetyNotice && (
        <div
          role="alert"
          data-testid="safety-notice"
          style={{
            margin: 'var(--s-3) var(--s-5)',
            padding: 'var(--s-4)',
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--danger-soft)',
            border: '1px solid var(--danger)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--s-2)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)', color: 'var(--danger)', fontWeight: 700, fontSize: 'var(--fs-13)' }}>
            <ShieldAlert size={15} />
            <span>危急重症入口：触发前门安全排查</span>
          </div>
          <div style={{ fontSize: 'var(--fs-12)', lineHeight: 1.6, color: 'var(--text-secondary)' }}>
            此类情形不做个体化方药分析，亦不会改写当前病症锚点。若档案本人正处于急性发作、
            剧烈压榨性胸痛、突发肢体偏瘫或急性大出血，请立即拨打 120 送医。
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => setSafetyNotice(false)}
              style={{
                padding: '5px 12px',
                borderRadius: 'var(--r-sm)',
                border: '0.5px solid var(--border)',
                backgroundColor: 'transparent',
                color: 'var(--text)',
                cursor: 'pointer',
                fontSize: 'var(--fs-12)',
              }}
            >
              我知道了
            </button>
          </div>
        </div>
      )}

      {/* 现代调理模式专属声明提示 */}
      {group.axis === 'lifestyle' && (
        <div
          data-testid="lifestyle-drawer-notice"
          style={{
            padding: 'var(--s-2) var(--s-5)',
            backgroundColor: 'var(--bg-sunken)',
            borderBottom: '0.5px solid var(--border-subtle)',
            fontSize: 'var(--fs-11)',
            color: 'var(--text-muted)',
            lineHeight: 1.5,
          }}
        >
          这里选择的是关注问题；并列内容不表示全部存在，具体情况由后续四诊辨析。
        </div>
      )}

      {/* 病症卡片列表 */}
      <div style={{ flex: 1, overflowY: 'auto', padding: 'var(--s-3) var(--s-4)', display: 'flex', flexDirection: 'column', gap: 'var(--s-2)' }}>
        {filtered.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 'var(--s-8) var(--s-4)', color: 'var(--text-muted)', fontSize: 'var(--fs-12)' }}>
            未找到与 "{query}" 匹配的病症
          </div>
        ) : (
          filtered.map((item) => {
            const isSelected = currentAnchor?.diseaseId === item.diseaseId;
            return (
              <div
                key={item.diseaseId}
                data-testid="drawer-secondary-item"
                data-disease-id={item.diseaseId}
                onClick={() => handleSelect(item)}
                style={{
                  padding: 'var(--s-3) var(--s-4)',
                  borderRadius: 'var(--r-sm)',
                  border: isSelected ? '1px solid var(--accent)' : '0.5px solid var(--border-subtle)',
                  backgroundColor: isSelected ? 'var(--accent-soft)' : 'var(--bg-panel-2)',
                  cursor: 'pointer',
                  transition: 'var(--t)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '2px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--s-2)' }}>
                  <span
                    style={{
                      fontWeight: 600,
                      fontSize: 'var(--fs-13)',
                      color: isSafety ? 'var(--danger)' : isSelected ? 'var(--accent)' : 'var(--text)',
                    }}
                  >
                    {item.plainLabel}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-1)', flexShrink: 0 }}>
                    {item.geekLabel && (
                      <span
                        data-testid="geek-label-badge"
                        style={{
                          fontSize: 'var(--fs-10)',
                          color: 'var(--text-muted)',
                          backgroundColor: 'var(--bg-sunken)',
                          border: '0.5px solid var(--border)',
                          padding: '1px 5px',
                          borderRadius: 'var(--r-xs)',
                        }}
                        title={item.geekLabel}
                      >
                        {item.geekLabel}
                      </span>
                    )}
                    {isSelected && (
                      <span style={{ fontSize: 'var(--fs-11)', color: 'var(--accent)', fontWeight: 600 }}>已选</span>
                    )}
                  </div>
                </div>
                {item.tcmLabel && (
                  <span
                    style={{
                      fontSize: 'var(--fs-11)',
                      color: isSelected ? 'var(--accent)' : 'var(--text-secondary)',
                      fontFamily: 'var(--font-serif)',
                    }}
                  >
                    {item.tcmLabel}
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>,
    document.body,
  );
}
