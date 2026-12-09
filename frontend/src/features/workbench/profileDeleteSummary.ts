import { sampleRequest } from '../../api/feedback';

/**
 * 删除确认卡的业务摘要：只回答“要删的是谁、这份记录是什么”，
 * 不复用删除预览里的工程清单。数据全部来自现有只读接口。
 */
export interface DeletionProfileSummary {
  name: string;
  gender: string;
  age: string;
  createdDate: string;
  latestComplaint: string;
  episodeCount: number;
  followUpCount: number;
  degraded: boolean;
  /** 病程与复诊是否已读取；false 表示只渲染首帧已知的档案身份字段。 */
  detailLoaded: boolean;
}

interface ProfileRow {
  profile_id?: string;
  name?: string;
  gender?: string;
  birth_year?: number;
  age?: number | string;
  created_at?: number | string;
}

interface EpisodeRow {
  episode_id?: string;
  chief_complaint?: string;
  encounter_type?: string;
  created_at?: number;
}

function formatDate(value: number | string | null | undefined): string {
  if (value === undefined || value === null || value === '') return '未记录';
  const numeric = typeof value === 'number' ? value : Number(value);
  const parsed = Number.isFinite(numeric) && String(value).trim() !== ''
    ? new Date(numeric > 1e12 ? numeric : numeric * 1000)
    : new Date(String(value));
  if (Number.isNaN(parsed.getTime())) return '未记录';
  return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
}

function genderOf(value: string | null | undefined): string {
  const key = String(value || '').trim().toLowerCase();
  if (key === '男' || key === 'male' || key === 'm') return '男';
  if (key === '女' || key === 'female' || key === 'f') return '女';
  return '未记录';
}

function ageOf(profile: { age?: number | string | null; birth_year?: number | null }): string {
  if (typeof profile.age === 'number' && profile.age > 0) return `${profile.age} 岁`;
  if (typeof profile.age === 'string' && profile.age.trim()) return profile.age.trim();
  if (typeof profile.birth_year === 'number' && profile.birth_year > 1900) {
    const age = new Date().getFullYear() - profile.birth_year;
    if (age >= 0 && age < 130) return `${age} 岁`;
  }
  return '未记录';
}

function fallback(name: string): DeletionProfileSummary {
  return {
    name: name.trim() || '未命名档案',
    gender: '未记录',
    age: '未记录',
    createdDate: '未记录',
    latestComplaint: '未记录',
    episodeCount: 0,
    followUpCount: 0,
    degraded: true,
    detailLoaded: true,
  };
}

/** 确认卡首帧：只用列表行已有的字段，保证点击删除即刻能看到“要删的是谁”。 */
export function summaryFromTarget(target: {
  name?: string | null;
  gender?: string | null;
  age?: number | string | null;
  birth_year?: number | null;
  created_at?: number | string | null;
}): DeletionProfileSummary {
  return {
    name: (target.name || '').trim() || '未命名档案',
    gender: genderOf(target.gender),
    age: ageOf(target),
    createdDate: formatDate(target.created_at),
    latestComplaint: '',
    episodeCount: 0,
    followUpCount: 0,
    degraded: false,
    detailLoaded: false,
  };
}

/**
 * 摘要读取失败不应堵死删除入口：姓名仍以已核验的档案名为准，
 * 其余字段标注“未记录”，并由界面明确提示部分信息未读取。
 */
export async function loadDeletionProfileSummary(
  profileId: string,
  fallbackName: string,
): Promise<DeletionProfileSummary> {
  let profile: ProfileRow | undefined;
  try {
    const rows = await sampleRequest<ProfileRow[]>('/profiles');
    profile = Array.isArray(rows) ? rows.find(row => row.profile_id === profileId) : undefined;
  } catch {
    return fallback(fallbackName);
  }
  if (!profile) return fallback(fallbackName);

  let episodes: EpisodeRow[] = [];
  let degraded = false;
  try {
    const rows = await sampleRequest<EpisodeRow[]>(`/profiles/${encodeURIComponent(profileId)}/episodes`);
    episodes = Array.isArray(rows) ? rows : [];
  } catch {
    degraded = true;
  }
  let followUpCount = 0;
  for (const episode of episodes) {
    if (!episode.episode_id) { degraded = true; continue; }
    try {
      const history = await sampleRequest<{ entries?: Array<{ round_index?: number | null; encounter_type?: string }> }>(
        `/profiles/${encodeURIComponent(profileId)}/episodes/${encodeURIComponent(episode.episode_id)}/history-summary`, undefined, 'GET', true,
      );
      if (!Array.isArray(history.entries)) { degraded = true; continue; }
      followUpCount += history.entries.filter(entry => entry.encounter_type === 'follow_up' || (typeof entry.round_index === 'number' && entry.round_index > 0)).length;
    } catch { degraded = true; }
  }

  const latest = [...episodes].sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))[0];
  return {
    name: (profile.name || fallbackName || '').trim() || '未命名档案',
    gender: genderOf(profile.gender),
    age: ageOf(profile),
    createdDate: formatDate(profile.created_at),
    latestComplaint: (latest?.chief_complaint || '').trim() || '未记录',
    episodeCount: episodes.length,
    followUpCount,
    degraded,
    detailLoaded: true,
  };
}
