import { networkInterfaces } from "node:os";

/** This Mac's Tailscale address, if Tailscale is on. Its addresses are in 100.64.0.0/10. */
export function tailscaleAddress(interfaces = networkInterfaces()): string | undefined {
  for (const [name, addresses = []] of Object.entries(interfaces)) {
    if (!/^(utun|tailscale)/.test(name)) continue;
    for (const { family, address } of addresses) {
      const [first, second = 0] = address.split(".").map(Number);
      if (family === "IPv4" && first === 100 && second >= 64 && second < 128) return address;
    }
  }
  return undefined;
}

/** Turns "mini", "mini:4680" or "100.64.0.1" into the hub's WebSocket address. */
export function hubUrl(hub: string, defaultPort: number): string {
  const match = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hub);
  if (!match) throw new Error(`"${hub}" is not a host name or address.`);
  return `ws://${match[1]}:${match[2] ?? defaultPort}`;
}
