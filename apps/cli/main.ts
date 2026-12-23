import { readFileSync } from "node:fs";
import { tokenFile } from "../server/auth.ts";
const [cmd = "help", ...args] = process.argv.slice(2);
if (cmd === "help") {
  console.log(`mc-agent · CLI
  limits | pilot | pilot-add <resource> <amount> [request-id]\n  health | model-check | status | tasks | memory [query] | task <id>
  goal <text>
  pause|resume|cancel <id>
  restock | restock-create <threshold> <target> <limit>
  restock-revoke <rule-id>
  camp | garden | farm | farm-pause | farm-resume | supplies | patrol | patrol-pause | patrol-resume | patrol-revoke
  stop | reset
  skill <id> on|off
  learn <name> <goal-id> | use <name> <version> | rollback <name> <version>`);
} else {
  const token =
    process.env.ADMIN_TOKEN ??
    readFileSync(
      tokenFile(process.env.DB_PATH ?? "data/agent.sqlite"),
      "utf8",
    ).trim();
  const base = "http://127.0.0.1:" + (process.env.HTTP_PORT ?? "3180");
  let url: string;
  let body: unknown;
  const id = () => encodeURIComponent(args[0] ?? "");
  switch (cmd) {
    case "limits":
      url = "/limits";
      break;
    case "pilot":
      url = "/pilot";
      break;
    case "pilot-add":
      url = "/pilot/allowance";
      body = {
        resource: args[0],
        amount: Number(args[1]),
        requestId: args[2] ?? crypto.randomUUID(),
      };
      break;
    case "camp":
      url = "/camp";
      break;
    case "farm":
      url = "/farm";
      break;
    case "farm-pause":
    case "farm-resume":
      url = "/farm/" + cmd.slice(5);
      body = {};
      break;
    case "garden":
      url = "/garden";
      break;
    case "supplies":
      url = "/supplies";
      break;
    case "patrol":
      url = "/patrol";
      break;
    case "patrol-pause":
    case "patrol-resume":
    case "patrol-revoke":
      url = "/patrol/" + cmd.slice(7);
      body = {};
      break;
    case "health":
      url = "/health";
      break;
    case "model-check":
      url = "/model/check";
      body = {};
      break;
    case "status":
      url = "/state";
      break;
    case "tasks":
      url = "/goals";
      break;
    case "restock":
      url = "/restock";
      break;
    case "restock-create":
      if (args.length !== 3 || args.some((value) => !/^\d+$/.test(value)))
        throw Error("Use restock-create <threshold> <target> <limit>");
      url = "/restock";
      body = {
        threshold: Number(args[0]),
        target: Number(args[1]),
        limit: Number(args[2]),
      };
      break;
    case "restock-revoke":
      url = "/restock/" + id() + "/" + cmd.slice("restock-".length);
      body = {};
      break;
    case "task":
      url = "/goals/" + id();
      break;
    case "memory":
      url = "/memory?q=" + encodeURIComponent(args.join(" "));
      break;
    case "goal":
      url = "/goals";
      body = {
        text: args.filter((a) => a !== "--confirm").join(" "),
        requestId: crypto.randomUUID(),
      };
      break;
    case "pause":
    case "resume":
    case "cancel":
      url = "/goals/" + id() + "/" + cmd;
      body = {};
      break;
    case "reset":
    case "stop":
      url = "/" + cmd;
      body = {};
      break;
    case "skill":
      if (!["on", "off"].includes(args[1])) throw Error("Use on or off");
      url = "/skills/" + id();
      body = { enabled: args[1] === "on" };
      break;
    case "learn":
      url = "/library";
      body = { name: args[0], goal: args[1] };
      break;
    case "rollback":
      url = "/library/select";
      body = { name: args[0], version: Number(args[1]) };
      break;
    case "use":
      url = "/goals";
      body = {
        requestId: crypto.randomUUID(),
        text: "执行 " + args[0],
        intent: { kind: "routine", name: args[0], version: Number(args[1]) },
      };
      break;
    default:
      throw Error("Unknown command. Run pnpm cli help");
  }
  const send = () =>
    fetch(base + "/api" + url, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + token,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(45000),
    });
  const res = await send().catch((error) => {
    if (url === "/goals") return send();
    throw error;
  });
  console.log(JSON.stringify(await res.json(), null, 2));
  if (!res.ok) process.exitCode = 1;
}
