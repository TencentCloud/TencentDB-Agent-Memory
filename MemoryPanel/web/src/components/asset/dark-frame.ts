/**
 * dark-frame.ts —— iframe 内嵌文档的深色注入。
 *
 * 转换后的富文档（pptx/xlsx/csv/odt/…）与原生 txt/html 在 iframe 内渲染，
 * 外部样式表无法穿透 iframe 边界，转换器又会在产物里写死 `background:#fff`
 * 的白纸样式 —— 于是在深色模式下会残留突兀白块。
 *
 * 这里在允许 same-origin 的 iframe 文档里注入一段"深色纸张"样式，随全局
 * 主题（<html theme-mode>）切换而增删。纯呈现层增强：不改文档内容与结构。
 *
 * 说明：PDF 由浏览器内置 PDF 查看器（PDFium）渲染，其纸张不受外部 CSS 控制，
 * 无法在此注入深色（见 AssetNativeFile 注释）；此函数对 PDF 为无害空操作。
 */
import { useEffect, type RefObject } from 'react';

const STYLE_ID = '__tdai_dark_doc_style';

const DARK_DOC_CSS = `
  :root, html, body {
    background: #1e1e1e !important;
    color: #e5e5e5 !important;
    color-scheme: dark;
  }
  body, body * { color: #e5e5e5; border-color: #3a3a3a; }
  a, a * { color: #69a1ff !important; }
  table { background: transparent !important; border-color: #3a3a3a !important; }
  th, td { background: transparent !important; border-color: #3a3a3a !important; }
  thead, th { background: #252525 !important; }
  pre, code, kbd, samp { background: #141414 !important; color: #e5e5e5 !important; }
  .slide, .page, .presentation-container, .spreadsheet-sheet, .spreadsheet-sheet.active {
    background: #1e1e1e !important;
    color: #e5e5e5 !important;
    border-color: #3a3a3a !important;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.6) !important;
  }
  .slide-note {
    background: #252525 !important;
    color: #cfcfcf !important;
    border-left-color: #a16207 !important;
  }
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-thumb { background: #4a4a4a; border-radius: 4px; }
  ::-webkit-scrollbar-track { background: transparent; }
`;

function isDarkTheme(): boolean {
  return document.documentElement.getAttribute('theme-mode') === 'dark';
}

/** 依据当前主题，向 iframe 文档注入 / 移除深色样式（可重复调用，幂等）。 */
export function applyDarkToFrame(iframe: HTMLIFrameElement | null): void {
  if (!iframe) return;
  let doc: Document | null = null;
  try {
    // 同源（sandbox=allow-same-origin / blob 同源）时可访问；PDF 查看器不可访问
    doc = iframe.contentDocument;
  } catch {
    return;
  }
  if (!doc || !doc.documentElement) return;

  const head = doc.head ?? doc.documentElement;
  let el = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;

  if (isDarkTheme()) {
    if (!el) {
      el = doc.createElement('style');
      el.id = STYLE_ID;
      head.appendChild(el);
    }
    if (el.textContent !== DARK_DOC_CSS) el.textContent = DARK_DOC_CSS;
  } else if (el) {
    el.remove();
  }
}

/**
 * 让某个 iframe 的文档内容跟随全局主题变为深色。
 * 监听根节点主题属性变化 + iframe 自身 load 事件（src/srcDoc 变化后重注入）。
 */
export function useDarkFrame(ref: RefObject<HTMLIFrameElement>): void {
  useEffect(() => {
    const run = () => applyDarkToFrame(ref.current);
    run();

    const observer = new MutationObserver(run);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['theme-mode', 'class'],
    });

    const iframe = ref.current;
    iframe?.addEventListener('load', run);
    return () => {
      observer.disconnect();
      iframe?.removeEventListener('load', run);
    };
  }, [ref]);
}