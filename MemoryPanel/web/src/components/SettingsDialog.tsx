/**
 * SettingsDialog — 全局设置弹窗（从顶栏⚙图标触发）。
 *
 * 当前只有一个 Tab：「权限管理」— 控制资源管理模块的开关
 * （Wiki / Code / Skill / Chat_Memory），防止未稳定使用的模块
 * 被注入内核运行。
 *
 * 后续可在 TABS 数组里追加其他 Tab（如通知、偏好设置等）。
 *
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Switch,
  Text,
  Tag,
  Modal,
} from 'tea-component';
import {
  BooksIcon,
  CodeIcon,
  ToolsIcon,
  ChatIcon,
} from 'tea-icons-react';
import { userConfigApi, type AssetCapabilityKey } from '@/lib/teamApi';
import { tea } from '@/lib/tea-bridge';
import { saveResourceToggle, type ResourceToggleState } from './resource-toggle-save';

// ===== 资源模块 =====

interface ResourceModule {
  id: string;
  paramKey: AssetCapabilityKey;
  labelKey: string;
  descKey: string;
  icon: JSX.Element;
}

const RESOURCE_MODULES: ResourceModule[] = [
  {
    id: 'wiki',
    paramKey: 'llm_wiki.enabled',
    labelKey: 'settings.module.wiki',
    descKey: 'settings.module.wiki.desc',
    icon: <BooksIcon size={16} />,
  },
  {
    id: 'code',
    paramKey: 'code_graph.enabled',
    labelKey: 'settings.module.code',
    descKey: 'settings.module.code.desc',
    icon: <CodeIcon size={16} />,
  },
  {
    id: 'skill',
    paramKey: 'skill.enabled',
    labelKey: 'settings.module.skill',
    descKey: 'settings.module.skill.desc',
    icon: <ToolsIcon size={16} />,
  },
  {
    id: 'chat_memory',
    paramKey: 'chat_memory.enabled',
    labelKey: 'settings.module.chatMemory',
    descKey: 'settings.module.chatMemory.desc',
    icon: <ChatIcon size={16} />,
  },
];

type SettingsTab = 'permissions';

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const activeTab: SettingsTab = 'permissions';

  const [toggles, setToggles] = useState<Record<AssetCapabilityKey, ResourceToggleState>>(() => ({
    'llm_wiki.enabled': { enabled: true, status: 'idle' },
    'code_graph.enabled': { enabled: true, status: 'idle' },
    'skill.enabled': { enabled: true, status: 'idle' },
    'chat_memory.enabled': { enabled: true, status: 'idle' },
  }));
  const [loading, setLoading] = useState(true);
  const requests = useRef(new Map<AssetCapabilityKey, symbol>());
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const activeRequests = requests.current;
    setLoading(true);
    setLoadError('');
    userConfigApi.getAssetCapabilities()
      .then((cfg) => {
        if (cancelled) return;
        setToggles({
          'llm_wiki.enabled': { enabled: cfg['llm_wiki.enabled'], status: 'idle' },
          'code_graph.enabled': { enabled: cfg['code_graph.enabled'], status: 'idle' },
          'skill.enabled': { enabled: cfg['skill.enabled'], status: 'idle' },
          'chat_memory.enabled': { enabled: cfg['chat_memory.enabled'], status: 'idle' },
        });
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      activeRequests.clear();
    };
  }, []);

  async function handleToggle(mod: ResourceModule, next: boolean) {
    if (loading) return;
    const key = mod.paramKey;
    const saved = await saveResourceToggle({
      key,
      previous: toggles[key].enabled,
      next,
      requests: requests.current,
      save: userConfigApi.setAssetCapability,
      update: (state) => setToggles((prev) => ({ ...prev, [key]: state })),
    });
    if (saved) {
      tea.notify.success(t(next ? 'settings.notify.enabled' : 'settings.notify.disabled', { label: t(mod.labelKey) }));
    }
  }

  return (
    <Modal visible caption={t('settings.caption')} size="m" onClose={onClose}>
      <Modal.Body>
      {activeTab === 'permissions' && (
        <div>
          <div style={{ paddingTop: 4 }}>
            <Text theme="label" style={{ display: 'block', marginBottom: 8 }}>
              {t('settings.title')}
            </Text>
            <Text theme="weak" style={{ display: 'block', marginBottom: 16, fontSize: 12 }}>
              {t('settings.desc')}
            </Text>
            {loadError && <Alert type="error" style={{ marginBottom: 12 }}>{loadError}</Alert>}
            {loading && <Alert type="info" style={{ marginBottom: 12 }}>{t('settings.loadingConfig')}</Alert>}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {RESOURCE_MODULES.map((mod) => {
                const toggle = toggles[mod.paramKey];
                const saving = toggle.status === 'saving';
                return (
                  <div
                    key={mod.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 12px',
                      border: '1px solid var(--tea-color-border-primary-default)',
                      borderRadius: 6,
                      background: toggle.enabled
                        ? 'var(--tea-color-bg-brand-lighten-default)'
                        : 'var(--tea-color-bg-primary-default)',
                      transition: 'background-color 0.15s',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <span style={{ color: 'var(--tea-color-text-secondary)', flexShrink: 0 }}>
                        {mod.icon}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Text style={{ fontSize: 13, fontWeight: 500 }}>
                            {t(mod.labelKey)}
                          </Text>
                          {saving ? (
                            <Tag theme="warning" variant="soft" size="sm">{t('settings.tag.saving')}</Tag>
                          ) : toggle.enabled ? (
                            <Tag theme="success" variant="soft" size="sm">{t('settings.tag.enabled')}</Tag>
                          ) : (
                            <Tag theme="default" variant="soft" size="sm">{t('settings.tag.disabled')}</Tag>
                          )}
                          {toggle.status === 'saved' && (
                            <Tag theme="success" variant="soft" size="sm">{t('settings.tag.saved')}</Tag>
                          )}
                        </div>
                        <Text theme="weak" style={{ fontSize: 12, marginTop: 2, display: 'block' }}>
                          {t(mod.descKey)}
                        </Text>
                        {toggle.status === 'failed' && (
                          <div role="alert" style={{ marginTop: 4, overflowWrap: 'anywhere' }}>
                            <Text theme="danger" style={{ fontSize: 12 }}>
                              {t('settings.notify.saveFailed', { msg: toggle.error })}
                            </Text>
                          </div>
                        )}
                      </div>
                    </div>
                    <Switch
                      value={toggle.enabled}
                      disabled={loading || saving}
                      onChange={(v) => void handleToggle(mod, v)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
      </Modal.Body>
    </Modal>
  );
}
