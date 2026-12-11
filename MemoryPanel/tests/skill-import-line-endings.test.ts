/**
 * 回归测试 #1934：SKILL.md frontmatter 提取前统一换行（LF / CRLF / 单独 CR）。
 * 覆盖：三种行尾提取一致、优先 YAML name、缺失 name 回退目录名、缺字段报错。
 */
import { describe, expect, it } from 'vitest';
import {
  extractSkillContent,
  normalizeSkillLineEndings,
  validateSkillFrontmatter,
} from '../web/src/lib/skill-import';

const SAMPLE_LF = '---\nname: actual-skill\ndescription: Demo skill\n---\n\n# Body\nLine 2\n';
const SAMPLE_CRLF = SAMPLE_LF.replace(/\n/g, '\r\n');
const SAMPLE_CR = SAMPLE_LF.replace(/\n/g, '\r');

describe('SKILL.md frontmatter line-ending normalization (#1934)', () => {
  it('extracts the same YAML name and LF content for LF, CRLF, and CR-only files', () => {
    const lf = extractSkillContent(SAMPLE_LF, 'folder-name');
    const crlf = extractSkillContent(SAMPLE_CRLF, 'folder-name');
    const cr = extractSkillContent(SAMPLE_CR, 'folder-name');

    expect(lf).toEqual({ name: 'actual-skill', content: SAMPLE_LF });
    expect(crlf).toEqual(lf);
    expect(cr).toEqual(lf);
    expect(normalizeSkillLineEndings(SAMPLE_CR)).toBe(SAMPLE_LF);
  });

  it('falls back to directory name only when frontmatter lacks name, and returns null if both are missing', () => {
    const noNameCr = '---\rdescription: Demo skill\r---\r\r# Body\r';
    expect(extractSkillContent(noNameCr, 'folder-name')).toEqual({
      name: 'folder-name',
      content: '---\ndescription: Demo skill\n---\n\n# Body\n',
    });
    expect(extractSkillContent(noNameCr, null)).toBeNull();
  });

  it('validates frontmatter consistently across LF, CRLF, and CR-only endings', () => {
    expect(validateSkillFrontmatter(SAMPLE_LF, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(SAMPLE_CRLF, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(SAMPLE_CR, 'actual-skill')).toBeNull();

    expect(validateSkillFrontmatter('---\rname: actual-skill\r---\r\rBody', 'actual-skill')).toBe(
      'noDescription',
    );
    expect(validateSkillFrontmatter('plain markdown without fence', 'actual-skill')).toBe(
      'noFrontmatter',
    );
    expect(validateSkillFrontmatter(SAMPLE_CR, 'Invalid_Name')).toBe('invalidName');
  });
});
