import { describe, expect, it } from 'vitest';
import { isAllowedFile } from '../wiki-format-store';

describe('isAllowedFile', () => {
  it('accepts supported extensions in paths that mix / and \\ separators', () => {
    expect(isAllowedFile('C:\\Users\\alice/docs/report.docx')).toBe(true);
    expect(isAllowedFile('very-long-folder/docs\\a.MD')).toBe(true);
  });

  it('keeps single-separator, dotfile and extensionless behavior', () => {
    expect(isAllowedFile('dir/report.docx')).toBe(true);
    expect(isAllowedFile('dir\\report.pdf')).toBe(true);
    expect(isAllowedFile('.md')).toBe(false);
    expect(isAllowedFile('README')).toBe(false);
  });
});
