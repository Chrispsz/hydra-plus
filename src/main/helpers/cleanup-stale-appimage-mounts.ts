import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { logger } from "@main/services/logger";

/**
 * SquashFS AppImage mounts are released by the kernel when the process
 * that mounted them dies. An instance that was SIGKILLed — or one of the
 * pre-4.13.8 instances that reached will-quit but never actually exited,
 * keeping its /tmp/.mount_hydra_* alive next to the freshly updated
 * AppImage — leaves the mount point and its extracted tree behind,
 * wasting several hundred MB of disk per leftover and confusing process
 * listings. On boot, release the mounts no living process refers to
 * anymore. The mount of the running instance is never touched.
 */

const MOUNT_POINT_PATTERN = /^\.mount_hydra_[A-Za-z0-9_]+$/;
const UNMOUNT_BINARIES = ["fusermount3", "fusermount", "umount"];

const isPathInside = (candidate: string, root: string) => {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
};

const readLinkSafe = (linkPath: string) => {
  try {
    return fs.readlinkSync(linkPath);
  } catch {
    return null;
  }
};

const getOwnMountPoint = (): string | null => {
  const appImagePath = process.env.APPIMAGE;
  if (!appImagePath) return null;

  const parent = path.dirname(path.resolve(appImagePath));
  return MOUNT_POINT_PATTERN.test(path.basename(parent)) &&
    path.dirname(parent) === "/tmp"
    ? parent
    : null;
};

const listLiveProcessReferences = (mountPoint: string): string[] => {
  const references: string[] = [];

  let entries: string[] = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return references;
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;

    const executable = readLinkSafe(`/proc/${entry}/exe`);
    if (executable && isPathInside(executable, mountPoint)) {
      references.push(`${entry}:exe`);
      break;
    }

    const workingDirectory = readLinkSafe(`/proc/${entry}/cwd`);
    if (workingDirectory && isPathInside(workingDirectory, mountPoint)) {
      references.push(`${entry}:cwd`);
      break;
    }

    try {
      const environ = fs.readFileSync(`/proc/${entry}/environ`, "utf8");
      if (environ.includes(mountPoint)) {
        references.push(`${entry}:env`);
        break;
      }
    } catch {
      // Processes owned by other users cannot be inspected — that is fine.
    }
  }

  return references;
};

const unmountDirectory = (mountPoint: string) =>
  new Promise<boolean>((resolve) => {
    let attemptsLeft = UNMOUNT_BINARIES.length;

    const tryNext = (index: number) => {
      if (index >= UNMOUNT_BINARIES.length) {
        resolve(false);
        return;
      }

      const binary = UNMOUNT_BINARIES[index];
      const child = spawn(
        binary,
        binary === "umount" ? ["-l", mountPoint] : ["-u", mountPoint],
        { stdio: "ignore", shell: false }
      );

      child.once("error", () => {
        attemptsLeft -= 1;
        if (attemptsLeft <= 0) resolve(false);
        else tryNext(index + 1);
      });

      child.once("exit", (code) => {
        if (code === 0) {
          resolve(true);
          return;
        }
        attemptsLeft -= 1;
        if (attemptsLeft <= 0) resolve(false);
        else tryNext(index + 1);
      });
    };

    tryNext(0);
  });

export const cleanupStaleAppImageMounts = async (): Promise<number> => {
  if (process.platform !== "linux" || !process.env.APPIMAGE) return 0;

  const ownMountPoint = getOwnMountPoint();

  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir("/tmp", {
      withFileTypes: true,
    });
  } catch {
    return 0;
  }

  const staleMountPoints = entries
    .filter(
      (entry) => entry.isDirectory() && MOUNT_POINT_PATTERN.test(entry.name)
    )
    .map((entry) => path.join("/tmp", entry.name))
    .filter((mountPoint) => mountPoint !== ownMountPoint);

  if (staleMountPoints.length === 0) return 0;

  let cleaned = 0;

  for (const mountPoint of staleMountPoints) {
    const references = listLiveProcessReferences(mountPoint);

    if (references.length > 0) {
      logger.info("Skipping AppImage mount still in use", {
        mountPoint,
        references: references[0],
      });
      continue;
    }

    const unmounted = await unmountDirectory(mountPoint);
    if (unmounted) {
      cleaned += 1;
      logger.info("Released a stale AppImage mount", { mountPoint });
    } else {
      logger.warn("Could not release a stale AppImage mount", {
        mountPoint,
      });
    }

    // fusermount removes the mount directory on success; leftovers (for
    // example from an unmount that raced a new mount) are best-effort
    // removed so /tmp does not accumulate empty directories.
    await fs.promises.rmdir(mountPoint).catch(() => undefined);
  }

  return cleaned;
};
