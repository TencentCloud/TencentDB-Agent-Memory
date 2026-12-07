// theme.test.mjs —— 主题逻辑全面回归（node --test + jsdom）
// 覆盖：默认跟随系统 / 持久化读取 / 手动切换 / 持久化失败(隐私沙箱) /
//       系统主题变化（P3 回归：手动选择不被覆盖）/ 三态循环 / 取消订阅 / 不抛异常。
// 运行：cd MemoryPanel/web && node --test tests/theme.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const THEME_TS = resolve(__dirname, '../src/lib/theme.ts');
const KEY = 'tdai-memory.theme';
let counter = 0;

// 可控 matchMedia mock：可设置初始 matches 并触发 change（同一实例，便于监听器收到事件）
function makeMql(initialDark) {
  const listeners = new Set();
  const state = { matches: !!initialDark };
  return {
    media: '(prefers-color-scheme: dark)',
    get matches() { return state.matches; },
    addEventListener(type, cb) { if (type === 'change') listeners.add(cb); },
    removeEventListener(type, cb) { if (type === 'change') listeners.delete(cb); },
    // 兼容旧式监听
    addListener(cb) { listeners.add(cb); },
    removeListener(cb) { listeners.delete(cb); },
    _fire(dark) { state.matches = !!dark; for (const cb of [...listeners]) cb({ matches: state.matches }); },
    _count() { return listeners.size; },
  };
}

// 建立全新 DOM/存储/matchMedia，再以全新查询串导入 theme.ts（得到独立模块实例/内存态）
async function freshTheme({ storage = 'real', dark = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/' });
  global.window = dom.window;
  global.document = dom.window.document;
  const mql = makeMql(dark);
  dom.window.matchMedia = () => mql;
  global.matchMedia = dom.window.matchMedia;

  if (storage === 'broken') {
    const bad = {
      getItem() { throw new Error('storage blocked'); },
      setItem() { throw new Error('storage blocked'); },
      removeItem() { throw new Error('storage blocked'); },
    };
    Object.defineProperty(globalThis, 'localStorage', { value: bad, configurable: true });
    Object.defineProperty(dom.window, 'localStorage', { value: bad, configurable: true });
  } else if (storage && typeof storage === 'object') {
    const map = new Map(Object.entries(storage));
    const ls = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: (k) => { map.delete(k); },
    };
    Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true });
    Object.defineProperty(dom.window, 'localStorage', { value: ls, configurable: true });
  } else {
    Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true });
  }

  const mod = await import(pathToFileURL(THEME_TS).href + '?t=' + (++counter));
  return { mod, mql, dom, doc: dom.window.document };
}

const rootTheme = (doc) => doc.documentElement.getAttribute('theme-mode');
const isDarkClass = (doc) => doc.documentElement.classList.contains('dark');

test('默认无存储：跟随系统（浅）', async () => {
  const { mod, doc } = await freshTheme({ dark: false });
  assert.equal(mod.getThemeMode(), 'system');
  assert.equal(mod.applyTheme(), 'light');
  assert.equal(rootTheme(doc), 'light');
  assert.equal(isDarkClass(doc), false);
});

test('默认无存储：跟随系统（深）', async () => {
  const { mod, doc } = await freshTheme({ dark: true });
  assert.equal(mod.getThemeMode(), 'system');
  assert.equal(mod.applyTheme(), 'dark');
  assert.equal(rootTheme(doc), 'dark');
  assert.equal(isDarkClass(doc), true);
});

test('读取已持久化 dark', async () => {
  const { mod, doc } = await freshTheme({ storage: { [KEY]: 'dark' }, dark: false });
  assert.equal(mod.getThemeMode(), 'dark');
  assert.equal(mod.applyTheme(), 'dark');
  assert.equal(rootTheme(doc), 'dark');
});

test('持久化可用时，手动切换写入存储并立即生效', async () => {
  const { mod, doc } = await freshTheme({ storage: {}, dark: true });
  assert.equal(mod.setThemeMode('light'), 'light');
  assert.equal(globalThis.localStorage.getItem(KEY), 'light');
  assert.equal(mod.getThemeMode(), 'light');
  assert.equal(rootTheme(doc), 'light');
});

// —— P3 核心回归：持久化不可用 + 手动选深色 + 系统切浅色，页面必须保持深色 ——
test('P3回归：存储不可用时手动深色不被系统浅色覆盖', async () => {
  const { mod, mql, doc } = await freshTheme({ storage: 'broken', dark: true });
  assert.equal(mod.getThemeMode(), 'system'); // 存储不可用 → 初值 system
  // 订阅系统变化（模拟组件挂载）
  const seen = [];
  mod.onSystemThemeChange((r) => seen.push(r));

  assert.equal(mod.setThemeMode('dark'), 'dark');   // 手动选深色（写入存储失败但内存记住）
  assert.equal(rootTheme(doc), 'dark');
  assert.equal(mod.getThemeMode(), 'dark');          // 内存偏好 = dark（旧实现会误判 system）

  mql._fire(false);                                  // 系统切到浅色
  assert.equal(rootTheme(doc), 'dark', '页面应仍为深色（手动选择不被系统覆盖）');
  assert.equal(isDarkClass(doc), true);
  assert.equal(mod.getThemeMode(), 'dark');
  assert.deepEqual(seen, [], '监听器不应以 system 触发覆盖手动选择');
});

test('P3回归：存储不可用时手动浅色不被系统深色覆盖', async () => {
  const { mod, mql, doc } = await freshTheme({ storage: 'broken', dark: false });
  mod.onSystemThemeChange(() => {});
  assert.equal(mod.setThemeMode('light'), 'light');
  mql._fire(true);
  assert.equal(rootTheme(doc), 'light', '页面应仍为浅色');
  assert.equal(mod.getThemeMode(), 'light');
});

test('存储不可用时 setThemeMode 不抛异常且生效', async () => {
  const { mod, doc } = await freshTheme({ storage: 'broken', dark: false });
  assert.doesNotThrow(() => mod.setThemeMode('dark'));
  assert.equal(rootTheme(doc), 'dark');
  assert.equal(mod.getThemeMode(), 'dark');
});

test('system 模式下系统主题变化应跟随切换', async () => {
  const { mod, mql, doc } = await freshTheme({ storage: {}, dark: true });
  assert.equal(mod.getThemeMode(), 'system');
  const seen = [];
  mod.onSystemThemeChange((r) => seen.push(r));
  mql._fire(false); // 系统 深→浅
  assert.equal(rootTheme(doc), 'light');
  assert.deepEqual(seen, ['light']);
  mql._fire(true);  // 系统 浅→深
  assert.equal(rootTheme(doc), 'dark');
  assert.deepEqual(seen, ['light', 'dark']);
});

test('三态循环 system→dark→light→system', async () => {
  const { mod } = await freshTheme({ storage: {}, dark: false });
  assert.equal(mod.nextThemeMode('system'), 'dark');
  assert.equal(mod.nextThemeMode('dark'), 'light');
  assert.equal(mod.nextThemeMode('light'), 'system');
});

test('onSystemThemeChange 取消订阅后不再触发', async () => {
  const { mod, mql } = await freshTheme({ storage: {}, dark: false });
  let calls = 0;
  const off = mod.onSystemThemeChange(() => { calls++; });
  mql._fire(true);
  assert.equal(calls, 1);
  off();
  mql._fire(false);
  assert.equal(calls, 1, '取消订阅后不应再回调');
});