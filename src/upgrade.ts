import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { ProfileFacts } from "./host-types.js";

/**
 * 升级提示：把「有新版本」翻译成一条能直接粘进终端的命令。
 *
 * 为什么要在 Host 侧算：安装形态写在 profile 的 package.json 里（`link:` / 版本号 /
 * git URL），只有宿主知道当前 profile 叫 desktop 还是 web。面板只负责显示与复制。
 */

export type UpgradeMode = "git" | "package" | "path" | "unknown";

export interface UpgradeHint {
  /** 当前 profile 名；非 profile 模式为 null。 */
  profile: string | null;
  /** 升级路径：本地 git 仓库、包管理器、纯本地目录，或无法判断。 */
  mode: UpgradeMode;
  /** profile package.json 里的安装形态原文，供排障时对照。 */
  installSpec: string | null;
  /** 逐行可执行的命令；空数组表示只能人工处理。 */
  commands: string[];
}

export interface UpgradeOptions {
  /** 插件自己的包名，用来在 profile 依赖里定位安装形态。 */
  packageName: string;
  /** 上游仓库地址，无法判断形态时作为重装目标。 */
  repoUrl: string;
  latestVersion: string | null;
  profile?: ProfileFacts;
}

/** 带空白的路径（尤其 Windows 的 Program Files）不引号就会被 shell 拆开。 */
function quote(value: string): string {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readInstallSpec(profileDir: string, packageName: string): Promise<string | null> {
  try {
    const raw = await readFile(join(profileDir, "package.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return null;
    const dependencies = (parsed as { dependencies?: unknown }).dependencies;
    if (dependencies === null || typeof dependencies !== "object") return null;
    const spec = (dependencies as Record<string, unknown>)[packageName];
    return typeof spec === "string" && spec.trim() !== "" ? spec.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 按安装形态给出命令：
 * - `link:` / `file:` 指向本地目录：有 `.git` 就 pull + 重建，否则只能提示目录位置；
 * - git / http 地址：用仓库地址重装（拿最新）；
 * - 版本号 / dist-tag：装到刚查到的版本；
 * - 什么都没有（非 profile 部署）：退回仓库地址，并标记为 unknown 让界面说明。
 */
export async function resolveUpgradeHint(options: UpgradeOptions): Promise<UpgradeHint> {
  const profileName =
    typeof options.profile?.name === "string" && options.profile.name !== "" ? options.profile.name : null;
  const profileDir =
    typeof options.profile?.dir === "string" && options.profile.dir !== "" ? options.profile.dir : null;
  const installSpec = profileDir === null ? null : await readInstallSpec(profileDir, options.packageName);
  const addCommand = (target: string) =>
    profileName === null ? `dsh plugin add ${target}` : `dsh plugin --profile ${profileName} add ${target}`;

  const localPrefix = /^(link|file):/i;
  if (installSpec !== null && localPrefix.test(installSpec) && profileDir !== null) {
    const target = resolve(profileDir, installSpec.replace(localPrefix, ""));
    if (await exists(join(target, ".git"))) {
      return {
        profile: profileName,
        mode: "git",
        installSpec,
        commands: [`cd ${quote(target)}`, "git pull", "npm install", "npm run build"],
      };
    }
    return { profile: profileName, mode: "path", installSpec, commands: [`cd ${quote(target)}`] };
  }

  // git 地址、tarball、http 地址都无法用版本号钉住，直接重装拿最新，并跟着重启宿主。
  if (installSpec !== null && /^(git|github|git\+|https?:)/i.test(installSpec)) {
    return { profile: profileName, mode: "package", installSpec, commands: [addCommand(options.repoUrl)] };
  }

  if (installSpec !== null) {
    const target = options.latestVersion === null ? `${options.packageName}@latest` : `${options.packageName}@${options.latestVersion}`;
    return { profile: profileName, mode: "package", installSpec, commands: [addCommand(target)] };
  }

  return { profile: profileName, mode: "unknown", installSpec, commands: [addCommand(options.repoUrl)] };
}
