/// <reference types="vite/client" />
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useAgents, useTeams } from '@/services';
import { tasksApi, type BackendTask } from '@/lib/teamApi';
import { useAuthStore } from '@/stores/auth';
import { CopyButton } from './CopyButton';

const cli = 'node src/manage.mjs';
const downloads = `${import.meta.env.BASE_URL}downloads/`;
// Only interpolate simple IDs into commands shared between PowerShell and POSIX shells.
const safeId = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/;
const conversationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function releaseVersion(signal: AbortSignal) {
  const manifest = await fetch(`${downloads}tdam.json`, { cache: 'no-cache', signal });
  if (!manifest.ok) return null;
  const { version, bytes } = await manifest.json();
  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version) ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0
  )
    return null;
  // A missing asset can return the SPA fallback with a successful status.
  const url = `${downloads}tdam-${version}.zip`;
  let zip = await fetch(url, { method: 'HEAD', cache: 'no-cache', signal });
  if (zip.status === 405) {
    zip = await fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-cache', signal });
    // Stop the download if the server ignores Range and sends the whole archive.
    void zip.body?.cancel();
  }
  if (!zip.ok || zip.headers.get('content-type')?.includes('text/html')) return null;
  if (zip.status === 206) {
    return zip.headers.get('content-range') === `bytes 0-0/${bytes}` ? version : null;
  }
  const size = zip.headers.get('content-length');
  return size && +size !== bytes ? null : version;
}

function Download() {
  const { t } = useTranslation();
  const [version, setVersion] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    releaseVersion(controller.signal)
      .catch(() => null)
      .then((value) => {
        if (!controller.signal.aborted) setVersion(value);
      });
    return () => controller.abort();
  }, []);
  return (
    <div className="guide-package-download">
      <div>
        <b>{t('guide.agy.package', { version: version ?? '—' })}</b>
        <small>{t('guide.agy.requirements')}</small>
      </div>
      {version ? (
        <a href={`${downloads}tdam-${version}.zip`} download>
          {t('guide.agy.download')} (ZIP)
        </a>
      ) : (
        <small role="status">
          {t(version === null ? 'guide.agy.unavailable' : 'guide.prepare.reading')}
        </small>
      )}
    </div>
  );
}

function Command({ value }: { value: string }) {
  const { t } = useTranslation();
  return (
    <div className="guide-command primary">
      <code>{value}</code>
      <CopyButton value={value} label={t('guide.copyCmd')} />
    </div>
  );
}

type GuideTarget = { scope: string; history: boolean };

function TaskSetup({
  team,
  target,
  scope,
  history,
}: GuideTarget & { team: string; target: string }) {
  const { t } = useTranslation();
  const [tasks, setTasks] = useState<BackendTask[]>([]);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState('');
  useEffect(() => {
    let active = true;
    tasksApi.list(team).then(
      (rows) => {
        if (active) setTasks(rows.filter((row) => row.team_id === team));
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [team]);
  const task = tasks.find((row) => row.task_id === selected)?.task_id;
  const destination = task ? `${target} --task ${task}` : target;
  return (
    <>
      <div className="guide-prepare-row">
        <label>
          {t('guide.agy.task')}
          <select value={task || ''} onChange={(event) => setSelected(event.target.value)}>
            <option value="">{t('guide.agy.noTask')}</option>
            {tasks.map((row) => (
              <option key={row.task_id} value={row.task_id}>
                {row.title} · {row.task_id}
              </option>
            ))}
          </select>
        </label>
        {failed && <small role="status">{t('guide.agy.taskUnavailable')}</small>}
      </div>
      {task && !safeId.test(task) ? (
        <small className="guide-mode-notice" role="alert">
          {t('guide.agy.invalidId')}
        </small>
      ) : history ? (
        <History key={scope + destination} scope={scope} destination={destination} />
      ) : (
        <>
          <Command value={`${cli} setup${scope} ${destination}`} />
          <Command value={`${cli} doctor${scope}`} />
          <Command value={`${cli} status${scope}`} />
        </>
      )}
    </>
  );
}

function Target({ scope, history }: GuideTarget) {
  const { t } = useTranslation();
  const auth = useAuthStore((s) => s.auth);
  const user = auth?.user_id;
  const instance = auth?.instance_id || '';
  const { activeTeam, loading: teamsLoading } = useTeams();
  const team = activeTeam?.team_id || '';
  const { agents, loading } = useAgents(team);
  const own = agents.filter((a) => user && a.owner_user_id === user && a.team_id === team);
  const [selected, setSelected] = useState<{
    user?: string;
    team: string;
    instance: string;
    agent: string;
  }>();
  const selectedAgent =
    selected && selected.user === user && selected.team === team && selected.instance === instance
      ? selected.agent
      : '';
  const agent = own.find((a) => a.agent_id === selectedAgent)?.agent_id || '';
  const { origin, hostname, protocol } = window.location;
  const secure =
    protocol === 'https:' ||
    (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
  const valid = [instance, team, agent].every((id) => safeId.test(id));
  let notice = '';
  if (!instance || !user) notice = t('guide.agy.missingSession');
  else if (!teamsLoading && !loading) {
    if (!team) notice = t('guide.agy.missingTeam');
    else if (selectedAgent && !agent) notice = t('guide.agy.agentUnavailable');
    else if (!own.length) notice = t('guide.agy.noAgents');
    else if (agent && !valid) notice = t('guide.agy.invalidId');
  }

  return (
    <>
      <div className="guide-prepare">
        <div className="guide-prepare-row">
          <b>{t('guide.agy.panelUrl')}</b>
          <code className="guide-prepare-value">{origin}</code>
          <b>{t('guide.agy.instance')}</b>
          <code className="guide-prepare-value">{instance || '—'}</code>
        </div>
        <div className="guide-prepare-row">
          <b>{t('guide.agy.team')}</b>
          <span>{activeTeam?.name || '—'}</span>
          <label>
            {t('guide.agy.agent')}
            <select
              value={agent}
              onChange={(e) => setSelected({ user, team, instance, agent: e.target.value })}
              disabled={!own.length}
            >
              <option value="">
                {t(loading || teamsLoading ? 'guide.prepare.reading' : 'guide.agy.select')}
              </option>
              {own.map((a) => (
                <option key={a.agent_id} value={a.agent_id}>
                  {a.name} · {a.agent_id}
                </option>
              ))}
            </select>
          </label>
          <Link className="guide-key-link" to="/team/agents">
            {t('menu.team_agents')} →
          </Link>
        </div>
        <small>
          {t('guide.agy.key')}{' '}
          <Link className="guide-key-link" to="/team/api-keys">
            {t('menu.api_keys')} →
          </Link>
        </small>
        <details>
          <summary>{t('guide.agy.desktop')}</summary>
          <p>{t('guide.agy.windows')}</p>
          <p>{t('guide.agy.mac')}</p>
          <p>{t('guide.agy.restart')}</p>
        </details>
        {!secure && (
          <small className="guide-mode-notice" role="alert">
            {t('guide.agy.https')}
          </small>
        )}
        {notice && (
          <small className="guide-mode-notice" role="alert">
            {notice}
          </small>
        )}
      </div>
      {!history && <p>{t('guide.agy.capture')}</p>}
      {secure && valid && (
        <>
          <TaskSetup
            key={JSON.stringify([instance, user, team, agent])}
            team={team}
            scope={scope}
            history={history}
            target={`--panel "${origin}" --service ${instance} --team ${team} --agent ${agent}`}
          />
          {!history && (
            <div className="guide-verify">
              <h3>{t('guide.agy.verify')}</h3>
              <p className="guide-verify-desc">{t('guide.agy.check')}</p>
              <p className="guide-verify-desc">{t('guide.agy.trouble')}</p>
            </div>
          )}
        </>
      )}
    </>
  );
}

function History({ scope, destination }: { scope: string; destination: string }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState('memory');
  const [session, setSession] = useState('');
  const valid = conversationId.test(session);
  const command = `${cli} import${scope} ${destination} --session ${session} --extract ${mode}`;
  return (
    <>
      <div className="guide-prepare-row">
        <label>
          {t('guide.agy.session')}
          <input
            value={session}
            placeholder="UUID"
            onChange={(e) => setSession(e.target.value.trim())}
            aria-invalid={!!session && !valid}
          />
        </label>
        <label>
          {t('guide.agy.channel')}
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="memory">{t('guide.agy.channel.memory')}</option>
            <option value="skill">{t('guide.agy.channel.skill')}</option>
            <option value="both">{t('guide.agy.channel.both')}</option>
          </select>
        </label>
      </div>
      {session && !valid && (
        <p className="guide-mode-notice" role="alert">
          {t('guide.agy.invalidSession')}
        </p>
      )}
      {mode !== 'memory' && <p className="guide-mode-notice">{t('guide.agy.skill')}</p>}
      {valid && (
        <>
          <p>{t('guide.agy.dryRun')}</p>
          <Command value={`${command} --dry-run`} />
          <p>{t('guide.agy.write')}</p>
          <Command value={command} />
        </>
      )}
    </>
  );
}

export function AntigravityGuide({ step }: { step: 'download' | 'ide' | 'history' }) {
  const { t } = useTranslation();
  const [workspace, setWorkspace] = useState(false);
  const scope = workspace ? ' --workspace "PROJECT"' : '';
  return (
    <div className="guide-history guide-antigravity">
      {step === 'download' && <Download />}
      {step === 'history' && (
        <>
          <h3>{t('guide.agy.import')}</h3>
          <p>{t('guide.agy.importHint')}</p>
        </>
      )}
      <div className="guide-prepare-row">
        <b>{t('guide.agy.scope')}</b>
        <div className="guide-mode-options">
          {[false, true].map((value) => (
            <button
              key={String(value)}
              type="button"
              className={workspace === value ? 'active' : ''}
              aria-pressed={workspace === value}
              onClick={() => setWorkspace(value)}
            >
              {t(value ? 'guide.agy.workspace' : 'guide.agy.user')}
            </button>
          ))}
        </div>
        <small>{t(workspace ? 'guide.agy.project' : 'guide.agy.location')}</small>
      </div>
      {step === 'download' && (
        <>
          <p>{t('guide.agy.install')}</p>
          <Command value={`${cli} install${scope}`} />
          <p className="guide-run-hint">{t('guide.agy.upgrade')}</p>
        </>
      )}
      {step !== 'download' && <Target scope={scope} history={step === 'history'} />}
    </div>
  );
}
