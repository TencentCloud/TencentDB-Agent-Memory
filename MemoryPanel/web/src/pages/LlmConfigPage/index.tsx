/**
 * LlmConfigPage — 网关 LLM 配置界面。
 *
 * 直接读写官网 tdai-gateway.yaml 的 llm 段（单一事实源），作为配置文件方案
 * 的界面补充。仅 5 个字段：baseUrl / apiKey / model / maxTokens / timeoutMs。
 * 无多模型、无 failover、无探测。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, Input, Justify, Layout, Text, Alert } from 'tea-component';
import {
  getLlmConfig,
  saveLlmConfig,
  type LlmConfig,
  type LlmConfigGetResult,
} from '@/lib/api/llm-config';
import './style.css';

const { Body, Content } = Layout;
const EMPTY: LlmConfig = {
  baseUrl: '',
  apiKey: '',
  model: '',
  maxTokens: 4096,
  timeoutMs: 300000,
};

export function LlmConfigPage() {
  const { t } = useTranslation();
  const [form, setForm] = useState<LlmConfig>(EMPTY);
  const [meta, setMeta] = useState<LlmConfigGetResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getLlmConfig();
      setMeta(data);
      setForm(data.config ?? EMPTY);
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const setField = <K extends keyof LlmConfig>(key: K, value: LlmConfig[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const onSave = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const result = await saveLlmConfig({
        ...form,
        maxTokens: Number(form.maxTokens),
        timeoutMs: Number(form.timeoutMs),
      });
      setMessage({ type: 'success', text: result.message });
      await refresh();
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Body>
      <Content>
        <Content.Header title={t('llmConfig.title')} />
        <Content.Body full>
          <Card>
            <Card.Body>
              {message && (
                <Alert type={message.type} style={{ marginBottom: 16 }}>
                  {message.text}
                </Alert>
              )}
              <ConfigForm form={form} setField={setField} loading={loading} t={t} />
              <Justify
                left={
                  <Text reset className="tdai-llm-config-path">
                    {t('llmConfig.configPath')}: {meta?.configPath ?? '—'}
                  </Text>
                }
                right={
                  <Button type="primary" loading={saving} disabled={loading} onClick={onSave}>
                    {t('llmConfig.save')}
                  </Button>
                }
              />
            </Card.Body>
          </Card>
        </Content.Body>
      </Content>
    </Body>
  );
}

type SetField = <K extends keyof LlmConfig>(key: K, value: LlmConfig[K]) => void;
type Translate = (key: string) => string;

function ConfigForm({
  form,
  setField,
  loading,
  t,
}: {
  form: LlmConfig;
  setField: SetField;
  loading: boolean;
  t: Translate;
}) {
  return (
    <div className="tdai-llm-config-form">
      <Field label={t('llmConfig.baseUrl')} hint={t('llmConfig.baseUrlHint')}>
        <Input
          value={form.baseUrl}
          disabled={loading}
          onChange={(value) => setField('baseUrl', value)}
          placeholder="https://api.example.com/v1"
        />
      </Field>
      <Field label={t('llmConfig.model')} hint={t('llmConfig.modelHint')}>
        <Input
          value={form.model}
          disabled={loading}
          onChange={(value) => setField('model', value)}
        />
      </Field>
      <Field label={t('llmConfig.apiKey')} hint={t('llmConfig.apiKeyHint')}>
        <Input
          value={form.apiKey}
          disabled={loading}
          onChange={(value) => setField('apiKey', value)}
          placeholder="sk-..."
        />
      </Field>
      <Field label={t('llmConfig.maxTokens')} hint={t('llmConfig.maxTokensHint')}>
        <Input
          value={String(form.maxTokens)}
          disabled={loading}
          onChange={(value) => setField('maxTokens', Number(value) || 0)}
        />
      </Field>
      <Field label={t('llmConfig.timeoutMs')} hint={t('llmConfig.timeoutMsHint')}>
        <Input
          value={String(form.timeoutMs)}
          disabled={loading}
          onChange={(value) => setField('timeoutMs', Number(value) || 0)}
        />
      </Field>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="tdai-llm-config-field">
      <Text className="tdai-llm-config-label">{label}</Text>
      {children}
      <Text reset className="tdai-llm-config-hint">
        {hint}
      </Text>
    </div>
  );
}
