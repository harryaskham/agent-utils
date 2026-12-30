import { isAbsolute } from "node:path";

/**
 * `execFile` for caco. A Pi process keeps the CACO_BIN it was started with, and an update deletes
 * the Nix store path it names: a caco named by a path that is gone is the PATH's instead
 * (cacophony bd-a18aa9).
 */
export function execCaco(execFileImpl, command, args, options, callback) {
  return execFileImpl(command, args, options, (error, stdout, stderr) => {
    if (error?.code === "ENOENT" && isAbsolute(command)) execFileImpl("caco", args, options, callback);
    else callback(error, stdout, stderr);
  });
}
