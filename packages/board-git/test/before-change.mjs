// Act at one exact change a sync makes to the files of a board folder. Between two of them it runs no
// Git, so there is no Git call to act at. Imported by a test for its own process, or loaded with
// `node --import` for a command that is to be killed: STOP_BEFORE is the path and the count.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const names = ["renameSync", "rmSync"];

/**
 * Call `act` with the changed path right before each rename to, or removal of, `target` or a path in it
 * (never in its `.git`), numbered from 1. What `act` throws is what the change throws. Returns the undo.
 */
export function beforeChange(target, act) {
  const real = Object.fromEntries(names.map((name) => [name, fs[name]]));
  let count = 0;
  for (const name of names) {
    fs[name] = (...args) => {
      const at = String(name === "renameSync" ? args[1] : args[0]);
      const inside = path.relative(target, at);
      if (!inside.startsWith("..") && !path.isAbsolute(inside) && !inside.split(path.sep).includes(".git")) act(++count, at, String(args[0]));
      return real[name](...args);
    };
  }
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  };
}

if (process.env.STOP_BEFORE) {
  const { target, nth } = JSON.parse(process.env.STOP_BEFORE);
  beforeChange(target, (count) => {
    if (count === nth) process.kill(process.pid, "SIGKILL");
  });
}
