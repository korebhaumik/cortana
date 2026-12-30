import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface Power {
  /** Has a battery, so it may be asleep or away. */
  portable: boolean;
  onBattery: boolean;
}

/** Reads macOS's power state. Anything else counts as a desktop. */
export async function readPower(): Promise<Power> {
  try {
    const { stdout } = await promisify(execFile)("pmset", ["-g", "batt"], { timeout: 5000 });
    return parsePower(stdout);
  } catch {
    return { portable: false, onBattery: false };
  }
}

export const parsePower = (text: string): Power => ({
  portable: text.includes("InternalBattery"),
  onBattery: text.includes("InternalBattery") && text.includes("'Battery Power'"),
});
