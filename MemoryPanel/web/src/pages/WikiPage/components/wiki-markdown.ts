/** Wiki 专用 remark 插件：为标题生成稳定锚点，并把 [[page|label]] 转成链接节点（跳过代码块和已有链接）。 */
type MdNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, unknown> };
};

export function remarkWikiLinks() {
  return (tree: MdNode) => {
    const used = new Map<string, number>();
    const textOf = (node: MdNode): string =>
      node.value ?? node.children?.map(textOf).join('') ?? '';

    const visit = (node: MdNode) => {
      if (
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'link' ||
        node.type === 'linkReference'
      ) {
        return;
      }
      if (node.type === 'heading') {
        const slug = textOf(node)
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s_-]/gu, '')
          .replace(/\s/g, '-');
        if (slug) {
          let id = slug;
          let suffix = used.get(slug) ?? 0;
          while (used.has(id)) id = `${slug}-${++suffix}`;
          used.set(slug, suffix);
          used.set(id, 0);
          node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id } };
        }
      }
      if (!node.children) return;
      node.children = node.children.flatMap((child): MdNode[] => {
        if (child.type !== 'text') {
          visit(child);
          return [child];
        }
        const value = child.value ?? '';
        const out: MdNode[] = [];
        const pattern = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
        let last = 0;
        for (const match of value.matchAll(pattern)) {
          const index = match.index ?? 0;
          if (index > last) out.push({ type: 'text', value: value.slice(last, index) });
          out.push({
            type: 'link',
            url: match[1].trim(),
            children: [{ type: 'text', value: (match[2] || match[1]).trim() }],
          });
          last = index + match[0].length;
        }
        if (last === 0) return [child];
        if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
        return out;
      });
    };

    visit(tree);
  };
}
