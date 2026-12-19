import { spawnSync } from "node:child_process";

export interface GamemodeAvailability {
  /**
   * The 64-bit stack works: gamemoderun exists in PATH, the libraries are
   * registered and the daemon answers. The toggle stays usable in this
   * state.
   */
  available: boolean;
  /**
   * Proton still runs many games as 32-bit processes; without the 32-bit
   * libraries (lib32-gamemode) those keep running without Feral
   * GameMode's optimizations even though the toggle is enabled. Reported
   * separately so the UI can hint at the missing package instead of
   * silently disabling the whole feature.
   */
  has32BitLibraries: boolean;
}

const runLdconfig = (ldconfigPath: string) =>
  spawnSync(ldconfigPath, ["-p"], {
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    shell: false,
  });

const readLibraries = () => {
  const ldconfigPaths = ["/usr/sbin/ldconfig", "/sbin/ldconfig", "ldconfig"];

  for (const ldconfigPath of ldconfigPaths) {
    const libraryCheck = runLdconfig(ldconfigPath);
    if (libraryCheck.error || libraryCheck.status !== 0) continue;

    const cache = libraryCheck.stdout;
    const has64Bit =
      cache.includes("libgamemode.so") && cache.includes("libgamemodeauto.so");
    if (!has64Bit) return null;

    // ldconfig prints the owning directory on every line, so a 32-bit
    // entry lives under /usr/lib32 (or /lib32) while 64-bit entries are
    // under /usr/lib.
    const lib32Lines = cache.split("\n").filter((line) => /lib32\//.test(line));
    const has32Bit =
      lib32Lines.some((line) => line.includes("libgamemode.so")) &&
      lib32Lines.some((line) => line.includes("libgamemodeauto.so"));

    return { cache, has32Bit };
  }

  return null;
};

export const getGamemodeAvailability = (): GamemodeAvailability => {
  if (process.platform !== "linux") {
    return { available: false, has32BitLibraries: false };
  }

  const commandCheck = spawnSync("/bin/sh", ["-c", "command -v gamemoderun"], {
    stdio: "ignore",
    shell: false,
  });

  if (commandCheck.status !== 0 || commandCheck.error) {
    return { available: false, has32BitLibraries: false };
  }

  const libraries = readLibraries();
  if (!libraries) {
    return { available: false, has32BitLibraries: false };
  }

  const probe = spawnSync("gamemoderun", ["/bin/sh", "-c", "exit 0"], {
    stdio: "ignore",
    shell: false,
  });

  const available = !probe.error && probe.status === 0;

  return { available, has32BitLibraries: available && libraries.has32Bit };
};

export const isGamemodeAvailable = (): boolean =>
  getGamemodeAvailability().available;
