import { describe, expect, it } from 'vitest';
import {
  extractSkillContent,
  validateSkillFrontmatter,
} from '../web/src/lib/skill-import';

const SAMPLE_LF = '---\nname: actual-skill\ndescription: Demo skill\n---\n\n# Body\nLine 2\n';
const SAMPLE_CRLF = SAMPLE_LF.replace(/\n/g, '\r\n');
const SAMPLE_CR = SAMPLE_LF.replace(/\n/g, '\r');

describe('SKILL.md line-ending normalization (#1934)', () => {
  it('extracts frontmatter name consistently across LF, CRLF, and CR-only while preserving raw content', () => {
    expect(extractSkillContent(SAMPLE_LF, 'folder-name')).toEqual({
      name: 'actual-skill',
      content: SAMPLE_LF,
    });
    expect(extractSkillContent(SAMPLE_CRLF, 'folder-name')).toEqual({
      name: 'actual-skill',
      content: SAMPLE_CRLF,
    });
    expect(extractSkillContent(SAMPLE_CR, 'folder-name')).toEqual({
      name: 'actual-skill',
      content: SAMPLE_CR,
    });

    expect(extractSkillContent('---\rname: actual-skill # note\r---\r# Body', 'folder-name')?.name).toBe(
      'actual-skill',
    );
    expect(extractSkillContent('---\rname: eof-skill\r---', 'folder-name')?.name).toBe('eof-skill');
    expect(extractSkillContent('---\rdescription: Demo skill\r---\r\r# Body\r', 'folder-name')?.name).toBe(
      'folder-name',
    );
  });

  it('validates frontmatter consistently across LF, CRLF, and CR-only', () => {
    expect(validateSkillFrontmatter(SAMPLE_LF, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(SAMPLE_CRLF, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(SAMPLE_CR, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter('---\rname: actual-skill\r---\r\rBody', 'actual-skill')).toBe(
      'noDescription',
    );
    expect(validateSkillFrontmatter('plain markdown', 'actual-skill')).toBe('noFrontmatter');
    expect(validateSkillFrontmatter(SAMPLE_CR, 'Bad_Name')).toBe('invalidName');
  });
});
