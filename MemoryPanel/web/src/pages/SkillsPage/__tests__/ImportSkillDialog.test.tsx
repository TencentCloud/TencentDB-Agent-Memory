import { act, fireEvent, render, screen } from '@testing-library/react';
import { zipSync } from 'fflate';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ImportSkillDialog from '../components/ImportSkillDialog';

const { createSkill, listSkills, onImported } = vi.hoisted(() => ({
  createSkill: vi.fn(),
  listSkills: vi.fn(),
  onImported: vi.fn(),
}));

vi.mock('@/lib/api/skill-api', () => ({
  createSkill, listSkills, extractSkills: vi.fn(), SkillApiError: class extends Error {},
}));
vi.mock('@/lib/tea-bridge', () => ({ tea: { confirm: vi.fn() } }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('tea-icons-react', () => ({ FolderOpenIcon: () => null }));
vi.mock('tea-component', () => {
  const Container = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    Modal: Object.assign(Container, { Body: Container, Footer: Container }),
    Form: Object.assign(Container, { Item: Container }),
    Alert: Container,
    Button: ({ children, onClick, disabled }: {
      children: ReactNode; onClick: () => void; disabled: boolean;
    }) => <button onClick={onClick} disabled={disabled}>{children}</button>,
    Segment: ({ options, onChange }: {
      options: { value: string; text: string }[];
      onChange: (value: string) => void;
    }) => options.map(({ value, text }) =>
      <button key={value} onClick={() => onChange(value)}>{text}</button>,
    ),
    Select: () => null,
    Input: { TextArea: () => null },
  };
});

const skillText = '---\nname: actual-skill\ndescription: A sample skill\n---\n\n# Instructions\nDo the work.\n';

function fileAt(relativePath: string, content: BlobPart): File {
  const file = new File([content], relativePath.split('/').at(-1)!);
  Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

describe('Skill file import', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listSkills.mockReset().mockResolvedValue({ items: [] });
    createSkill.mockReset().mockResolvedValue({});
    onImported.mockReset();
    render(<ImportSkillDialog teamId="team-1" userId="user-1" onClose={vi.fn()} onImported={onImported} />);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function clickButton(label: string) {
    const button = screen.getByRole('button', { name: label });
    await vi.waitFor(() => expect(button).toBeEnabled());
    await act(async () => { fireEvent.click(button); });
  }

  async function submit(files: File[], label = 'importSkill.submit') {
    const input = document.querySelector('input[type="file"]')!;
    await act(async () => {
      fireEvent.change(input, { target: { files } });
      await vi.dynamicImportSettled();
    });
    await clickButton(label);
  }

  it.each([['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']])(
    'uses the YAML name and sends LF-normalized main content for %s',
    async (_label, eol) => {
      await submit([fileAt('folder-name/SKILL.md', skillText.replaceAll('\n', eol))]);
      expect(listSkills.mock.calls[0][0].filters.name_prefix).toBe('actual-skill');
      expect(createSkill).toHaveBeenCalledOnce();
      expect(createSkill).toHaveBeenCalledWith({
        user_id: 'user-1', team_id: 'team-1', agent_id: 'user-1',
        name: 'actual-skill', content: skillText, resources: undefined,
      });
      expect(document.body.textContent).toContain('importSkill.result.directory');
    },
  );

  it('accepts a ZIP with CR line endings and sends the same normalized main content', async () => {
    await clickButton('importSkill.mode.zip');
    const archive = zipSync({
      'folder-name/SKILL.md': new TextEncoder().encode(skillText.replaceAll('\n', '\r')),
    });
    await submit([new File([new Uint8Array(archive)], 'skill.zip')], 'importSkill.zip.submit');
    expect(createSkill).toHaveBeenCalledOnce();
    expect(createSkill.mock.calls[0][0]).toMatchObject({ name: 'actual-skill', content: skillText });
  });

  it('falls back to the directory name only when the frontmatter name is absent', async () => {
    const content = '---\r\ndescription: A sample skill\r\n---\r\nBody';
    await submit([fileAt('folder-name/SKILL.md', content)]);
    expect(createSkill.mock.calls[0][0]).toMatchObject({
      name: 'folder-name', content: content.replaceAll('\r\n', '\n'),
    });
  });

  it('shows the existing error when neither YAML nor directory provides a name', async () => {
    await submit([fileAt('SKILL.md', '---\r\ndescription: A sample skill\r\n---\r\nBody')]);
    expect(createSkill).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('importSkill.error.noName');
  });

  it.each(['name', 'description'])('surfaces the Core validation error for a missing %s', async (field) => {
    const message = `[skill][format] frontmatter missing required field '${field}'`;
    createSkill.mockRejectedValueOnce(new Error(message));
    const content = skillText.replace(new RegExp(`^${field}:.*\n`, 'm'), '').replaceAll('\n', '\r\n');
    await submit([fileAt('folder-name/SKILL.md', content)]);
    expect(createSkill).toHaveBeenCalledOnce();
    // Missing required frontmatter is still sent to Core for validation, not silently filled in.
    expect(createSkill.mock.calls[0][0].content).not.toMatch(new RegExp(`^${field}:`, 'm'));
    expect(document.body.textContent).toContain(message);
    expect(onImported).not.toHaveBeenCalled();
  });

  it('preserves binary bytes and text-resource line endings while normalizing only SKILL.md', async () => {
    const binary = new Uint8Array(70_000);
    binary.set([0, 255, 13, 10, 128, 254]);
    const script = '#!/bin/sh\r\necho hello\r\n';
    await submit([
      fileAt('folder-name/SKILL.md', skillText.replaceAll('\n', '\r\n')),
      fileAt('folder-name/files/image.png', binary),
      fileAt('folder-name/files/run.sh', script),
    ]);
    const payload = createSkill.mock.calls[0][0];
    expect(payload.content).toBe(skillText);
    expect(payload.resources).toEqual([
      { path: 'image.png', content: Buffer.from(binary).toString('base64'), encoding: 'base64' },
      { path: 'run.sh', content: script, encoding: 'utf-8' },
    ]);
  });
});
