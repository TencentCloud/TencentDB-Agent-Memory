import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { WikiSourcePageTree } from './wiki-source-page-tree';

it('keeps pages linked from an importable document visible and independently selectable', () => {
  const onToggleLeaf = vi.fn();
  const onToggleDir = vi.fn();
  render(
    <WikiSourcePageTree
      pages={[
        { externalId: '100', title: 'Entry', path: 'Entry', isDir: false },
        { externalId: '200', title: 'Linked', path: 'Linked', parentId: '100', isDir: false },
      ]}
      selectedPageIds={['100', '200']}
      onToggleLeaf={onToggleLeaf}
      onToggleDir={onToggleDir}
    />,
  );

  fireEvent.click(screen.getByText('Linked'));
  expect(onToggleLeaf).toHaveBeenCalledWith('200', false);
  fireEvent.click(screen.getByText(i18n.t('common.deselectAll')));
  expect(onToggleDir).toHaveBeenCalledWith(['100', '200'], false);
});
