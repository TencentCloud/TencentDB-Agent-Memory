import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { ImportAndIngestModal, type ImportSubmitPayload } from '../import-and-ingest-modal';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

const sourceUrl = 'https://example.org/docs';

function ExternalModal({ onSubmit }: { onSubmit: (payload: ImportSubmitPayload) => void }) {
  const [selectedPageIds, setSelectedPageIds] = useState<string[]>([]);
  return (
    <ImportAndIngestModal
      visible
      sourceType="iwiki"
      submitting={false}
      onClose={vi.fn()}
      onSubmit={onSubmit}
      external={{
        sourceProviders: [{ id: 'iwiki', auth_method: 'bearer', form_fields: [] }],
        formSourceType: 'iwiki',
        setFormSourceType: vi.fn(),
        formCredential: {},
        setCredentialField: vi.fn(),
        credConfigured: true,
        savingCred: false,
        fetchingTree: false,
        formSourceUrl: sourceUrl,
        setFormSourceUrl: vi.fn(),
        crawlMode: 'tree',
        setCrawlMode: vi.fn(),
        treeResult: {
          root: { rootType: 'dir', rootId: 'root', displayName: '文档' },
          pages: [
            { externalId: 'p1', title: '入门', path: 'intro' },
            { externalId: 'p2', title: '参考', path: 'reference' },
          ],
          importable: 2,
        },
        selectedPageIds,
        setSelectedPageIds,
        onFetchTree: vi.fn(),
      }}
    />
  );
}

function renderLocalModal() {
  const onSubmit = vi.fn();
  render(<ImportAndIngestModal visible submitting={false} onClose={vi.fn()} onSubmit={onSubmit} />);
  return onSubmit;
}

function clickSubmit(name: string) {
  const button = screen.getByRole('button', { name });
  expect(button).toBeEnabled();
  fireEvent.click(button);
}

describe('ImportAndIngestModal', () => {
  it('来源已回填时，空选、勾选一页、取消最后一页的按钮与实际提交一致', () => {
    const onSubmit = vi.fn();
    render(<ExternalModal onSubmit={onSubmit} />);
    expect(screen.getByDisplayValue(sourceUrl)).toBeInTheDocument();
    const page = screen.getByRole('checkbox', { name: '入门' });

    clickSubmit('重新抽取');
    fireEvent.click(page);
    clickSubmit('导入并抽取');
    fireEvent.click(page);
    clickSubmit('重新抽取');

    expect(onSubmit.mock.calls).toStrictEqual([
      [{ mode: 'reingest' }],
      [{ mode: 'external', source_url: sourceUrl, provider_id: 'iwiki', page_ids: ['p1'] }],
      [{ mode: 'reingest' }],
    ]);
  });

  it.each([
    ['文件名（如 note.md）', 'note.md'],
    ['Markdown 内容', '# 笔记'],
  ])('手填 Markdown 只填「%s」时禁止提交', (placeholder, value) => {
    const onSubmit = renderLocalModal();
    fireEvent.click(screen.getByText('Markdown'));
    fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
    const button = screen.getByRole('button', { name: '上传并抽取' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('选择本地文件后可上传并抽取，按原始字节提交 base64', async () => {
    const onSubmit = renderLocalModal();
    const file = new File(['hello'], 'note.md');
    const input = screen.getByRole('dialog').querySelector('input[type="file"]');
    if (!input) throw new Error('未找到文件选择框');
    fireEvent.change(input, { target: { files: [file] } });
    clickSubmit('上传并抽取');
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        mode: 'files',
        files: [{ filename: 'note.md', content: 'aGVsbG8=', encoding: 'base64' }],
      }),
    );
  });
});
