/**
 * ThemeToggle — 顶栏「明/暗」主题切换按钮。
 *
 * 三态循环：跟随系统 → 深色 → 浅色 → 跟随系统。
 * 按钮图标反映当前选择（Monitor = 跟随系统 / Moon = 深色 / Sun = 浅色），
 * 选择结果写入 localStorage（见 lib/theme.ts），默认（无记录）跟随系统。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Monitor, Moon, Sun } from 'lucide-react';
import {
  applyTheme,
  getThemeMode,
  nextThemeMode,
  onSystemThemeChange,
  setThemeMode,
  type ThemeMode,
} from '@/lib/theme';

const MODE_ICON = {
  system: Monitor,
  dark: Moon,
  light: Sun,
} as const;

export function ThemeToggle() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<ThemeMode>(() => getThemeMode());

  useEffect(() => {
    applyTheme(mode);
    return onSystemThemeChange(() => {
      /* 系统切换时由监听器直接更新根节点标记，无需重渲染图标 */
    });
  }, [mode]);

  const Icon = MODE_ICON[mode];

  return (
    <button
      type="button"
      className="_memory-global-header-icon-btn"
      title={t(`header.theme.${mode}`)}
      aria-label={t(`header.theme.${mode}`)}
      // data-theme-mode 便于点检/自动化断言当前主题选择
      data-theme-mode={mode}
      onClick={() => {
        const next = nextThemeMode(mode);
        setThemeMode(next);
        setMode(next);
      }}
    >
      <Icon size={16} />
    </button>
  );
}