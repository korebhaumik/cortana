import { rmSync } from "node:fs";
import { connect, createServer } from "node:net";

/** Makes sure only one of something runs. The lock goes away with the process, even if it crashes. */
export async function lock(path: string): Promise<() => Promise<void>> {
  if (await isLocked(path)) throw new Error("It's already running.");
  rmSync(path, { force: true }); // Left behind by a crash.
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return () => new Promise((resolve) => server.close(() => resolve()));
}

export function isLocked(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}
