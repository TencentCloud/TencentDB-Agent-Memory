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

  it('parses quoted scalars with trailing comments while preserving # inside quotes', () => {
    const doubleQuoted = '---\nname: "actual-skill" # note\ndescription: "Keep # inside" # trailing\n---\n\n# Body\n';
    const singleQuoted = "---\nname: 'actual-skill' # note\ndescription: 'Keep # inside' # trailing\n---\n\n# Body\n";

    const dq = extractSkillContent(doubleQuoted, 'folder-name');
    expect(dq).toEqual({ name: 'actual-skill', content: doubleQuoted });
    expect(validateSkillFrontmatter(doubleQuoted, dq!.name)).toBeNull();

    const sq = extractSkillContent(singleQuoted, 'folder-name');
    expect(sq).toEqual({ name: 'actual-skill', content: singleQuoted });
    expect(validateSkillFrontmatter(singleQuoted, sq!.name)).toBeNull();

    const hashOnlyInQuotes = '---\nname: actual-skill\ndescription: "#not-a-comment"\n---\n\nBody\n';
    expect(validateSkillFrontmatter(hashOnlyInQuotes, 'actual-skill')).toBeNull();

    const hashInsideSingleQuotes = "---\nname: actual-skill\ndescription: 'a # b' # trailing\n---\n\nBody\n";
    expect(validateSkillFrontmatter(hashInsideSingleQuotes, 'actual-skill')).toBeNull();

    const emptyQuotedWithComment = '---\nname: "" # comment\ndescription: "   " # comment\n---\n\nBody\n';
    expect(extractSkillContent(emptyQuotedWithComment, 'folder-name')?.name).toBe('folder-name');
    expect(validateSkillFrontmatter(emptyQuotedWithComment, 'folder-name')).toBe('noDescription');

    const commentOnlyValue = '---\nname: actual-skill\ndescription: # just a comment\n---\n\nBody\n';
    expect(validateSkillFrontmatter(commentOnlyValue, 'actual-skill')).toBe('noDescription');
  });

  it('matches Core 50,000-char body boundary when a single blank line follows the closing fence', () => {
    const body50000 = 'a'.repeat(50_000);
    const body50001 = 'a'.repeat(50_001);
    const raw50000 = `---\nname: actual-skill\ndescription: Demo skill\n---\n\n${body50000}`;
    const raw50001 = `---\nname: actual-skill\ndescription: Demo skill\n---\n\n${body50001}`;
    const rawCrlf50000 = `---\r\nname: actual-skill\r\ndescription: Demo skill\r\n---\r\n\r\n${body50000}`;
    const rawTwoBlankLines50000 = `---\nname: actual-skill\ndescription: Demo skill\n---\n\n\n${body50000}`;

    expect(extractSkillContent(raw50000, 'folder-name')).toEqual({
      name: 'actual-skill',
      content: raw50000,
    });
    expect(extractSkillContent(rawCrlf50000, 'folder-name')).toEqual({
      name: 'actual-skill',
      content: rawCrlf50000,
    });
    expect(validateSkillFrontmatter(raw50000, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(rawCrlf50000, 'actual-skill')).toBeNull();
    expect(validateSkillFrontmatter(raw50001, 'actual-skill')).toBe('bodyTooLong');
    expect(validateSkillFrontmatter(rawTwoBlankLines50000, 'actual-skill')).toBe('bodyTooLong');
  });
});
