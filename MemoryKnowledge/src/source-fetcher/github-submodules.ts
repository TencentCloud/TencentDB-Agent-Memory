import simpleGit from "simple-git";

// 仅接受无凭据的 GitHub HTTPS 仓库。相对地址由 git submodule init 按父仓库解析。
function githubSlug(url: string): string | undefined {
  const match = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (!match || match[2] === "." || match[2] === "..") return;
  return `${match[1]}/${match[2]}`.toLowerCase();
}

export function githubSubmodulesEnabled(url: string): boolean {
  const repos = process.env.KNOWLEDGE_GITHUB_SUBMODULES;
  if (!repos) return false;
  const slug = githubSlug(url);
  return !!slug && repos.split(",").some((repo) => repo.trim().toLowerCase() === slug);
}

/** 仅用于新克隆的工作区。先检查全部直接子模块的实际地址，再按 gitlink 检出。 */
export async function checkoutGitHubSubmodules(dir: string): Promise<void> {
  const git = simpleGit({
    baseDir: dir,
    // 仅允许在这个实例上把 helper 清空，子模块不使用服务端保存的凭据。
    unsafe: { allowUnsafeCredentialHelper: true },
    config: [
      "credential.helper=", "credential.interactive=false", "http.extraHeader=",
      "http.followRedirects=false", "submodule.recurse=false",
    ],
  });

  // 显式指定根路径，避免宿主机的 submodule.active 过滤掉直接依赖。
  await git.raw(["submodule", "init", "--", "."]);
  const config = await git.raw(["config", "--local", "--null", "--list"]);
  const urls = config.split("\0").filter((entry) => /^submodule\..+\.url\n/.test(entry));
  if (!urls.length) return;
  for (const entry of urls) {
    if (!githubSlug(entry.slice(entry.indexOf("\n") + 1))) {
      throw new Error("CodeGraph 仅支持公开的 GitHub HTTPS 子模块，请检查 .gitmodules 中的地址。");
    }
  }

  try {
    // 不传 --init 或 --recursive，只检出已注册并校验过的直接子模块。
    await git.raw(["submodule", "update", "--checkout", "--depth", "1"]);
  } catch {
    throw new Error("无法检出 GitHub 子模块，请检查子仓库是否公开、锁定的提交是否仍可获取。");
  }
}
