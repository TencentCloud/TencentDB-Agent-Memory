import { describe, expect, it } from 'vitest';
import {
  extractSkillContent,
  validateSkillFrontmatter,
} from '../web/src/lib/skill-import';

const SAMPLE_LF = '---\nname: actual-skill\ndescription: Demo skill\n---\n\n# Body\nLine 2\n';
const SAMPLE_CRLF = SAMPLE_LF.replace(/\n/g, '\r\n');
const SAMPLE_CR = SAMPLE_LF.replace(/\n/g, '\r');

describe('SKILL.md line-ending normalization (#1934)', () => {
  it('extracts frontmatter name consistently across LF, CRLF, and CR-only', () => {
    const expected = { name: 'actual-skill', content: SAMPLE_LF };
    expect(extractSkillContent(SAMPLE_LF, 'folder-name')).toEqual(expected);
    expect(extractSkillContent(SAMPLE_CRLF, 'folder-name')).toEqual(expected);
    expect(extractSkillContent(SAMPLE_CR, 'folder-name')).toEqual(expected);

    const noNameCr = '---\rdescription: Demo skill\r---\r\r# Body\r';
    expect(extractSkillContent(noNameCr, 'folder-name')).toEqual({
      name: 'folder-name',
      content: '---\ndescription: Demo skill\n---\n\n# Body\n',
    });
  });

  it('validates frontmatter consistently across LF, CRLF, and CR-only', () => {
    expect(validateSkillFrontmatter(SAMPLE_LF, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(SAMPLE_CRLF, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(SAMPLE_CR, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter('---\rname: actual-skill\r---\r\rBody', 'actual-skill')).toBe(
      'noDescription',
    );
  });
});
