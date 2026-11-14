import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
function quote(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}
async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
async function readInstallSpec(profileDir, packageName) {
  try {
    const raw = await readFile(join(profileDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return null;
    const dependencies = parsed.dependencies;
    if (dependencies === null || typeof dependencies !== "object") return null;
    const spec = dependencies[packageName];
    return typeof spec === "string" && spec.trim() !== "" ? spec.trim() : null;
  } catch {
    return null;
  }
}
async function resolveUpgradeHint(options) {
  const profileName = typeof options.profile?.name === "string" && options.profile.name !== "" ? options.profile.name : null;
  const profileDir = typeof options.profile?.dir === "string" && options.profile.dir !== "" ? options.profile.dir : null;
  const installSpec = profileDir === null ? null : await readInstallSpec(profileDir, options.packageName);
  const addCommand = (target) => profileName === null ? `dsh plugin add ${target}` : `dsh plugin --profile ${profileName} add ${target}`;
  const localPrefix = /^(link|file):/i;
  if (installSpec !== null && localPrefix.test(installSpec) && profileDir !== null) {
    const target = resolve(profileDir, installSpec.replace(localPrefix, ""));
    if (await exists(join(target, ".git"))) {
      return {
        profile: profileName,
        mode: "git",
        installSpec,
        commands: [`cd ${quote(target)}`, "git pull", "npm install", "npm run build"]
      };
    }
    return { profile: profileName, mode: "path", installSpec, commands: [`cd ${quote(target)}`] };
  }
  if (installSpec !== null && /^(git|github|git\+|https?:)/i.test(installSpec)) {
    return { profile: profileName, mode: "package", installSpec, commands: [addCommand(options.repoUrl)] };
  }
  if (installSpec !== null) {
    const target = options.latestVersion === null ? `${options.packageName}@latest` : `${options.packageName}@${options.latestVersion}`;
    return { profile: profileName, mode: "package", installSpec, commands: [addCommand(target)] };
  }
  return { profile: profileName, mode: "unknown", installSpec, commands: [addCommand(options.repoUrl)] };
}
export {
  resolveUpgradeHint
};
