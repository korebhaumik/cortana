import { WebSocket } from "ws";
import { joinReply, PROTOCOL, type AgentReport } from "../protocol.ts";

export interface JoinOptions {
  hubUrl: string;
  code: string;
  key: string;
  name: string;
  projects: string[];
  agents: AgentReport;
}

/** Asks a hub to accept this Mac, and waits for you to confirm it in Discord. Returns the hub's name for it. */
export function join({ hubUrl, ...request }: JoinOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${hubUrl}/join`, { handshakeTimeout: 10_000 });
    socket.on("open", () => socket.send(JSON.stringify({ type: "join", protocol: PROTOCOL, ...request })));
    socket.on("message", (data) => {
      const reply = joinReply.safeParse(JSON.parse(data.toString()));
      if (!reply.success) reject(new Error("The hub's answer made no sense. Update Cortana on both Macs."));
      else if (reply.data.type === "joined") resolve(reply.data.name);
      else reject(new Error(reply.data.reason));
      socket.close();
    });
    socket.on("error", (error) =>
      reject(
        new Error(
          error.message.includes("403")
            ? "The hub isn't expecting a new host. Use /hosts add in Discord for a code."
            : `Can't reach the hub: ${error.message}`,
        ),
      ),
    );
    socket.on("close", () => reject(new Error("The hub closed the connection before you confirmed.")));
  });
}
