/// <reference types="vitest/jsdom" />
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { unzipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { setPanelSession } from '@/lib/panelSession';
import { GuidePage } from '../index';

const mock = vi.hoisted(() => ({
  user: 'alice',
  team: 'team-a',
  agents: [
    { team_id: 'team-a', agent_id: 'agent-a', owner_user_id: 'alice', name: 'Alpha' },
    { team_id: 'team-a', agent_id: 'agent-b', owner_user_id: 'bob', name: 'Beta' },
    { team_id: 'team-b', agent_id: 'agent-c', owner_user_id: 'alice', name: 'Other team' },
  ],
  listTasks: vi.fn(),
  copy: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/services', () => ({
  useTeams: () => ({ activeTeam: { name: 'Team', team_id: mock.team }, loading: false }),
  useAgents: () => ({ agents: mock.agents, loading: false }),
}));
vi.mock('@/stores/auth', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ auth: { user_id: mock.user, instance_id: 'my-instance' } }),
}));
vi.mock('@/layouts/OnboardingGuide', () => ({ resetOnboarding: vi.fn() }));
vi.mock('@/lib/teamApi', () => ({
  tasksApi: { list: mock.listTasks },
  metaInstancesApi: {
    list: async () => [
      { instance_id: 'default', name: 'Test', proxy_endpoint: 'https://proxy.test' },
    ],
  },
}));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: {} } }));
vi.mock('@/pages/ChatMemoryPage/utils/memory-utils', () => ({ copyToClipboard: mock.copy }));

const page = (
  <MemoryRouter>
    <GuidePage />
  </MemoryRouter>
);
const click = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const cli = 'node src/manage.mjs';
const uuid = '00000000-1234-4567-8567-000000000001';

beforeEach(async () => {
  await i18n.changeLanguage('en-US');
  mock.user = 'alice';
  mock.team = 'team-a';
  mock.listTasks.mockResolvedValue([
    { task_id: 'task-1', team_id: 'team-a', title: 'Release' },
    { task_id: 'task-b', team_id: 'team-b', title: 'Unrelated' },
    { task_id: 'x && echo bad', team_id: 'team-a', title: 'Invalid' },
  ]);
  // A failed instance lookup must never cause native setup to switch to the proxy's fallback.
  setPanelSession({ instanceId: 'my-instance', userKey: 'secret-not-for-clipboard' });
});

describe('Antigravity guide', () => {
  it('offers a dedicated package, generates shell-safe commands for an owned Agent and previews before import', async () => {
    const { container } = render(page);
    click(/Antigravity/);
    expect(screen.getByRole('link', { name: /ZIP/ })).toHaveAttribute(
      'href',
      '/downloads/tdam-0.2.0.zip',
    );
    expect(screen.getByText(/Node.js 24/)).toHaveTextContent('protocol 1');
    expect(screen.getByText(`${cli} install`)).toBeInTheDocument();
    click(/^Workspace$/);
    const scope = ' --workspace "PROJECT"';
    expect(screen.getByText(`${cli} install${scope}`)).toBeInTheDocument();
    click(/Choose an Agent/);
    expect(screen.queryByText(/Beta|Other team/)).toBeNull();
    expect(screen.queryByText(/manage.mjs setup/)).toBeNull();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'agent-a' } });
    const setup = `${cli} setup${scope} --panel ${location.origin} --service my-instance --team team-a --agent agent-a`;
    const command = screen.getByText(setup);
    fireEvent.click(command.parentElement!.querySelector('button')!);
    await waitFor(() => expect(mock.copy).toHaveBeenCalledWith(setup));
    expect(screen.getByText(`${cli} doctor${scope}`)).toBeInTheDocument();
    expect(screen.getByText(`${cli} status${scope}`)).toBeInTheDocument();
    expect(container).not.toHaveTextContent(
      /secret-not-for-clipboard|proxy.test|baseURL|base_url/i,
    );
    click(/Preview and import/);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a && bad' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(container).not.toHaveTextContent('a && bad');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: uuid } });
    expect(
      screen.getByText(`${cli} import${scope} --session ${uuid} --extract memory --dry-run`),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'skill' } });
    const commandBase = `${cli} import${scope} --session ${uuid} --extract skill`;
    expect(screen.getByText(commandBase)).toBeInTheDocument();
    expect(screen.getByText(commandBase + ' --dry-run')).toBeInTheDocument();
    expect(container).toHaveTextContent(
      `--source antigravity${scope} --sessions ${uuid} --extract skill --dry-run`,
    );
  });

  it('offers only current-team tasks, validates IDs and clears the choice when changing Agents', async () => {
    const { container } = render(page);
    click(/Antigravity/);
    click(/Choose an Agent/);
    expect(container).toHaveTextContent('PowerShell');
    expect(container).toHaveTextContent('Contents/MacOS');
    expect(container).not.toHaveTextContent('secret-not-for-clipboard');
    const agent = screen.getByRole('combobox');
    fireEvent.change(agent, { target: { value: 'agent-a' } });
    await screen.findByRole('option', { name: /Release/ });
    expect(mock.listTasks).toHaveBeenCalledWith('team-a');
    expect(screen.queryByRole('option', { name: /Unrelated/ })).toBeNull();
    const task = screen.getByRole('combobox', { name: /Task/ });
    fireEvent.change(task, { target: { value: 'x && echo bad' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(/manage.mjs setup/)).toBeNull();
    fireEvent.change(task, { target: { value: 'task-1' } });
    expect(screen.getByText(/manage.mjs setup/)).toHaveTextContent('--task task-1');
    fireEvent.change(agent, { target: { value: '' } });
    mock.listTasks.mockRejectedValueOnce(new Error('offline'));
    fireEvent.change(agent, { target: { value: 'agent-a' } });
    await screen.findByText(/Tasks are unavailable/);
    expect(screen.getByText(/manage.mjs setup/)).not.toHaveTextContent('--task');
  });

  it('uses Chinese labels and drops a stale selection when the team or account changes', async () => {
    await i18n.changeLanguage('zh-CN');
    const { rerender, container } = render(page);
    fireEvent.click(await screen.findByRole('button', { name: /Antigravity/ }));
    click(/选择 Agent 并验证绑定/);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'agent-a' } });
    expect(screen.getByText(/manage.mjs setup/)).toHaveTextContent('--agent agent-a');
    expect(container).toHaveTextContent('显示包内容');
    expect(container).toHaveTextContent('托盘进程');
    expect(container).toHaveTextContent('先升级 Core，再升级 Panel');
    mock.team = 'team-b';
    rerender(
      <MemoryRouter>
        <GuidePage />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/manage.mjs setup/)).toBeNull();
    mock.team = 'team-a';
    mock.user = 'bob';
    rerender(
      <MemoryRouter>
        <GuidePage />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/manage.mjs setup/)).toBeNull();
    expect(screen.queryByText(/Alpha/)).toBeNull();
    expect(screen.getByText(/Beta/)).toBeInTheDocument();
    click(/预演后按通道导入/);
    expect(container).toHaveTextContent('导入 Antigravity 历史会话');
    expect(container).not.toHaveTextContent('guide.agy.');
  });

  it('keeps the existing proxy configurations separate, including Pi default-only routing', async () => {
    const { container } = render(page);
    expect(screen.getByRole('link', { name: /ZIP/ })).toHaveAttribute(
      'href',
      './downloads/tdai-memory-agents.zip?v=2',
    );
    click(/Connect your IDE/);
    await screen.findByText('https://proxy.test');
    click(/^Analyse$/);
    const manual = container.querySelector('.guide-ide-list')!;
    expect(manual.querySelectorAll('button')).toHaveLength(8);
    expect(manual).not.toHaveTextContent('Antigravity');
    const sources = [
      'claude-code',
      'codebuddy',
      'codex',
      'workbuddy',
      'dsh',
      'hermes',
      'openclaw',
      'pi',
    ];
    for (const [index, source] of sources.entries()) {
      fireEvent.click(manual.querySelectorAll('button')[index]);
      const suffix = source === 'pi' ? 'v1' : 'analyse';
      expect(container.querySelector('.guide-command.secondary code')).toHaveTextContent(
        `https://proxy.test/${source}/default/${suffix}`,
      );
    }
    expect(screen.getByRole('button', { name: 'Analyse' })).toBeDisabled();
    click(/Antigravity/);
    expect(container.querySelector('.guide-manual-panel')).toBeNull();
    click(/Memory Proxy/);
    expect(container.querySelector('.guide-command.secondary code')).toHaveTextContent(
      '/pi/default/v1',
    );
  });
});

// Optional distribution test. Execute only the management script with argument
// arrays, using the exact commands copied from the guide and a loopback Panel stub.
const candidate = process.env.TDAI_TEST_CANDIDATE_DIR;
it.skipIf(!candidate)(
  'runs the copied commands against the downloaded ZIP',
  async () => {
    const root = resolve(tmpdir());
    const home = await mkdtemp(join(root, 'tdam-guide-'));
    const project = join(home, '项目 with spaces');
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('TDAI_')) delete env[key];
    Object.assign(env, { HOME: home, USERPROFILE: home, TDAI_USER_KEY: 'guide-test-key' });
    const events: string[] = [];
    const diagnostics: unknown[] = [];
    const original = location.href;
    const panel = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      if (
        req.headers['x-tdai-user-key'] !== 'guide-test-key' ||
        req.headers['x-tdai-service-id'] !== 'my-instance' ||
        body.team_id !== 'team-a' ||
        body.agent_id !== 'agent-a' ||
        body.task_id !== 'task-1'
      ) {
        res.writeHead(403).end(JSON.stringify({ code: 403 }));
        return;
      }
      let data;
      if (req.url === '/api/v1/native/antigravity/binding/check') diagnostics.push(body.session_id);
      if (
        req.url === '/api/v1/native/antigravity/binding/check' ||
        req.url === '/api/v1/native/antigravity/binding/resolve'
      ) {
        data = { ...body, user_id: 'alice', protocol_version: 1, capabilities: ['capture/append'] };
      } else if (req.url === '/api/v1/native/antigravity/capture/append') {
        events.push(body.event_id);
        data = {
          event_id: body.event_id,
          channel: body.channel,
          duplicate: false,
          record_id: body.event_id,
        };
      } else {
        res.writeHead(404).end(JSON.stringify({ code: 404 }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data }));
    });
    try {
      panel.listen(0, '127.0.0.1');
      await once(panel, 'listening');
      const address = panel.address();
      if (!address || typeof address === 'string') throw Error('Missing test server address');
      jsdom.reconfigure({ url: `http://127.0.0.1:${address.port}/` });
      const log = join(
        home,
        '.gemini/antigravity/brain',
        uuid,
        '.system_generated/logs/transcript_full.jsonl',
      );
      await mkdir(dirname(log), { recursive: true });
      await mkdir(project);
      await copyFile('../../adapters/antigravity/test/fixtures/desktop-stop/transcript.jsonl', log);
      render(page);
      fireEvent.click(await screen.findByRole('button', { name: /Antigravity/ }));
      const href = screen.getByRole('link', { name: /ZIP/ }).getAttribute('href')!;
      const files = unzipSync(await readFile(join('public', href)));
      for (const [path, contents] of Object.entries(files)) {
        const actual = await readFile(join(candidate!, path));
        expect(actual.equals(contents), path).toBe(true);
      }
      const run = async (pattern: RegExp) => {
        const command = screen.getByText(pattern);
        let result = '';
        // The copy indicator may also reset while a slower CLI invocation is running.
        await act(async () => {
          fireEvent.click(command.parentElement!.querySelector('button')!);
          const copied: string = mock.copy.mock.lastCall![0];
          const [node, entry, ...args] = copied.split(' ');
          expect([node, entry]).toEqual(['node', 'src/manage.mjs']);
          const { stdout } = await promisify(execFile)(
            process.execPath,
            [entry, ...args.map((arg) => (arg === '"PROJECT"' ? project : arg))],
            { cwd: candidate, env, windowsHide: true, timeout: 30000 },
          );
          result = stdout;
        });
        return JSON.parse(result);
      };
      click(/^Workspace$/);
      expect((await run(/^node .* install /)).version).toBe('0.2.0');
      click(/Choose an Agent/);
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'agent-a' } });
      await screen.findByRole('option', { name: /Release/ });
      fireEvent.change(screen.getByRole('combobox', { name: /Task/ }), { target: { value: 'task-1' } });
      await run(/^node .* setup /);
      expect((await run(/^node .* doctor /)).protocol).toBe(1);
      expect(diagnostics).toEqual([undefined]);
      expect(await run(/^node .* status /)).toMatchObject({ installed: true, agent: 'agent-a', task: 'task-1' });
      click(/Preview and import/);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: uuid } });
      expect((await run(/^node .* --dry-run$/)).sessions[0].chat).toBe(4);
      expect(events).toHaveLength(0);
      expect((await run(/^node .* --extract memory$/)).sessions[0].confirmed).toBe(4);
      expect((await run(/^node .* --extract memory$/)).sessions[0].skipped).toBe(4);
      expect(events).toHaveLength(4);
      expect(new Set(events).size).toBe(4);
    } finally {
      jsdom.reconfigure({ url: original });
      await new Promise<void>((done) => panel.close(() => done()));
      if (dirname(home) === root) await rm(home, { recursive: true, force: true, maxRetries: 4 });
    }
  },
  120000,
);
