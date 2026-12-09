/**
 * 主题管理 —— light / dark / system 三态。
 *
 * 生效机制（不重写业务组件，只切换根节点标记）：
 *   1. <html theme-mode="dark"> —— 命中 tea-component 官方深色主题包
 *      （themes/default-dark.css 中的 `.tea-theme-dark,[theme-mode=dark]` 变量），
 *      同时让 index.css 里 `--background` 等语义变量自动解析为深色 Tea Token。
 *   2. <html class="dark"> —— 命中 Tailwind `dark:` 变体（tailwind.config.js 的
 *      darkMode: 'class'）以及 LoginGate 等自定义样式里的 `.dark` 分支。
 *   3. color-scheme —— 让原生控件（滚动条/输入框）跟随主题。
 *
 * 持久化：localStorage `tdai-memory.theme`（值 light | dark | system）；
 * 无存储或值为 system 时跟随系统 prefers-color-scheme。
 * 注：index.html 里有一段等价的内联初始化脚本，用于首屏渲染前消除闪烁，
 *     两处的存储键与判定逻辑必须保持一致。
 */
export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'tdai-memory.theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

function readStoredMode(): ThemeMode {
  try {
    const value = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (value === 'light' || value === 'dark' || value === 'system') return value;
  } catch {
    // 隐私模式/沙箱下 localStorage 可能不可用，退回跟随系统即可。
  }
  return 'system';
}

// 本页当前主题偏好（内存单一真源）。初值取持久化值；之后由 setThemeMode 维护，
// 不再每次从 localStorage 重读——这样持久化失败（隐私/沙箱/iframe 受限）时手动选择仍保留在内存，
// 系统主题监听器与组件重挂载都以此为准，不会被系统变化覆盖（修复评审 P3）。
let currentMode: ThemeMode = readStoredMode();

export function getThemeMode(): ThemeMode {
  return currentMode;
}

function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(DARK_QUERY).matches;
}

export function resolveTheme(mode: ThemeMode = currentMode): ResolvedTheme {
  if (mode === 'system') return systemPrefersDark() ? 'dark' : 'light';
  return mode;
}

/** 把主题标记写到根节点，返回实际生效的明/暗值。 */
export function applyTheme(mode: ThemeMode = currentMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  const root = document.documentElement;
  root.setAttribute('theme-mode', resolved);
  root.classList.toggle('dark', resolved === 'dark');
  root.style.colorScheme = resolved;
  return resolved;
}

/** 持久化并立即应用，返回实际生效的明/暗值。 */
export function setThemeMode(mode: ThemeMode): ResolvedTheme {
  // 先更新内存偏好（无论持久化成功与否）——保证本页选择始终以内存为准。
  currentMode = mode;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, mode);
  } catch {
    // 持久化失败（隐私模式/沙箱/配额）不影响本次及本页后续切换。
  }
  return applyTheme(mode);
}

const NEXT_MODE: Record<ThemeMode, ThemeMode> = {
  system: 'dark',
  dark: 'light',
  light: 'system',
};

export function nextThemeMode(mode: ThemeMode): ThemeMode {
  return NEXT_MODE[mode];
}

/**
 * 订阅系统配色变化：仅当用户当前选择为 system 时才重新应用主题。
 * 返回取消订阅函数。
 */
export function onSystemThemeChange(handler: (resolved: ResolvedTheme) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia(DARK_QUERY);
  const listener = () => {
    // 以内存偏好判断（而非重读 localStorage）：持久化失败时手动选择仍生效，
    // 系统主题变化不会覆盖用户手动选择的 light/dark（修复评审 P3）。
    if (currentMode === 'system') handler(applyTheme('system'));
  };
  mql.addEventListener('change', listener);
  return () => mql.removeEventListener('change', listener);
}