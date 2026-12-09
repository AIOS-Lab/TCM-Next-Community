// 第二轮修复 SPEC §3.3.1：自动化断言——前端不得再出现硬编码 px 字号，
// 且全部字号 Token 必须派生自 --font-scale（否则顶栏三档控件即为虚假 UI）。
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(process.cwd(), 'src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(tsx?|css)$/.test(full) && !full.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

const files = walk(SRC);

describe('字号三档真实驱动（静态断言）', () => {
  it('内联 fontSize 不得出现硬编码 px 数值', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf-8');
      const re = /fontSize:\s*['"`]\s*\d+(\.\d+)?px\s*['"`]/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        offenders.push(`${f.replace(SRC, 'src')} → ${m[0]}`);
      }
    }
    expect(offenders, `发现硬编码 px 字号：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('design-tokens.css 的字号 Token 全部派生自 --font-scale', () => {
    const css = readFileSync(join(SRC, 'styles', 'design-tokens.css'), 'utf-8');
    const tokens = ['--fs-11', '--fs-12', '--fs-13', '--fs-14', '--fs-15', '--fs-16', '--fs-reading', '--fs-20', '--fs-24', '--fs-30'];
    for (const t of tokens) {
      const m = new RegExp(`${t}\\s*:\\s*([^;]+);`).exec(css);
      expect(m, `缺少字号 Token ${t}`).toBeTruthy();
      expect(m![1]).toContain('var(--font-scale)');
    }
  });

  it('三档倍率为 0.92／1.06／1.28', () => {
    const css = readFileSync(join(SRC, 'styles', 'design-tokens.css'), 'utf-8');
    for (const scale of ['sm', 'md', 'lg']) {
      expect(css).toContain(`:root[data-font-scale="${scale}"]`);
    }
    expect(/:root\[data-font-scale="sm"\]\s*\{\s*--font-scale:\s*0\.92;/.test(css)).toBe(true);
    expect(/:root\[data-font-scale="md"\]\s*\{\s*--font-scale:\s*1\.06;/.test(css)).toBe(true);
    expect(/:root\[data-font-scale="lg"\]\s*\{\s*--font-scale:\s*1\.28;/.test(css)).toBe(true);
  });

  it('字号档位不得用 transform: scale() 冒充缩放（会使布局与点击区失真）', () => {
    const css = readFileSync(join(SRC, 'styles', 'design-tokens.css'), 'utf-8');
    const blocks = css.match(/:root\[data-font-scale="[a-z]+"\]\s*\{[^}]*\}/g) ?? [];
    expect(blocks.length).toBe(3);
    for (const b of blocks) {
      expect(b).not.toMatch(/transform:\s*scale\(/);
      expect(b).toContain('--font-scale:');
    }
  });

  it('不再残留无消费者的 --fs-scale（注释除外）', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const raw = readFileSync(f, 'utf-8');
      // 去掉块注释与行注释后再查，避免把「已废弃变量说明」误判为残留使用
      const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      if (text.includes('--fs-scale')) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });
});
