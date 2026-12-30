import { describe, expect, it } from 'vitest';
import { previewerIdFor } from '../client-previewer-map';

describe('previewerIdFor', () => {
  it('resolves previewers for paths that mix / and \\ separators', () => {
    expect(previewerIdFor('C:\\Users\\alice/docs/report.docx')).toBe('docx-preview');
    expect(previewerIdFor('very-long-folder/docs\\a.XLSX')).toBe('sheetjs');
  });

  it('keeps single-separator, dotfile and extensionless behavior', () => {
    expect(previewerIdFor('dir/report.docx')).toBe('docx-preview');
    expect(previewerIdFor('dir\\report.xlsx')).toBe('sheetjs');
    expect(previewerIdFor('.docx')).toBeUndefined();
    expect(previewerIdFor('README')).toBeUndefined();
  });
});
