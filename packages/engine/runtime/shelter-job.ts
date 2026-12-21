import type { Action, Goal, Pos } from "../contracts.ts";
import type {
  ShelterMaterial,
  ShelterPlan,
  ShelterPolicy,
  SurveyCounts,
} from "../cognition/shelter.ts";

export class ShelterCommandError extends Error {}

export type ShelterRequirements = {
  kind: "build";
  material?: ShelterMaterial;
  summary: string;
};

const exteriorMaterials = [
  ["oak_planks", "橡木木板|橡木板|木板|木墙|木屋|oak planks?|wooden"],
  ["cobblestone", "圆石|圆石墙|cobblestone"],
] as const;

// Keep directly stated material constraints even if the model omits them.
export function explicitShelterMaterial(requests: readonly string[]) {
  let required: ShelterMaterial | "conflict" | undefined;
  for (const request of requests) {
    const text = request.normalize("NFKC");
    if (
      /(?:材料|用料|材质)(?:可以)?(?:不限|随意|都行)|any (?:allowed )?materials?/iu.test(
        text,
      )
    ) {
      required = undefined;
      continue;
    }
    const included = new Set<ShelterMaterial>();
    const excluded = new Set<ShelterMaterial>();
    for (const [material, words] of exteriorMaterials) {
      const token = "(?:" + words + ")";
      const exclude = new RegExp(
        "(?:不要|不能|不可|不得|不许|别|不用|禁止)\\s*(?:使用|用)?\\s*" +
          token +
          "|\\b(?:no|without|must not use|do not use|don't use)\\s+" +
          token,
        "iu",
      );
      const include = new RegExp(
        "(?:^|[^不别禁仅])(?:墙(?:和屋顶)?|屋顶)?\\s*(?:可以改用|可以用|改用|换成|必须使用|必须用|必须是|只许用|只能用|只用|指定|就用|用)\\s*" +
          token +
          "|\\b(?:must use|only use|made of|out of|change to)\\s+" +
          token,
        "iu",
      );
      if (exclude.test(text)) excluded.add(material);
      if (
        include.test(text) ||
        (material === "oak_planks" &&
          /木墙|木屋|\bwooden (?:wall|roof|shelter)/iu.test(text))
      )
        included.add(material);
    }
    for (const material of excluded) {
      // A negated material mention may also match the broad positive expression.
      included.delete(material);
    }
    if (
      excluded.size === 0 &&
      exteriorMaterials.every(([, words]) =>
        new RegExp(words, "iu").test(text),
      ) &&
      /(?:或|都行|都可以|二选一|任选|也可以|\beither\b)/iu.test(text)
    ) {
      required = undefined;
      continue;
    }
    if (included.size > 1 || excluded.size === 2) {
      required = "conflict";
    } else if (included.size === 1) {
      required = [...included][0];
    } else if (excluded.size === 1) {
      required = exteriorMaterials.find(([item]) => !excluded.has(item))![0];
    }
  }
  return required;
}

export type ShelterJournal = {
  action: Action;
  cells: { at: Pos; before: string | null }[];
  inventory: Record<string, number>;
};

export type ShelterJob = {
  number: number;
  owner: string;
  policy: ShelterPolicy;
  revision: number;
  clarifications: string[];
  requirements?: ShelterRequirements;
  requirementsRevision?: number;
  plan?: ShelterPlan;
  planRevision?: number;
  planSequence: number;
  cleared: number;
  clearedCells: Pos[];
  built: { at: Pos; item: string }[];
  started: boolean;
  pending?: ShelterJournal;
  recheckTool?: string;
  // A single torch committed for this cabin stays reserved through its next survey.
  torchHandoff?: string;
  waiting?: "input" | "model" | "verify" | "site" | "lighting" | "review";
  waitingSince?: number;
  survey?: SurveyCounts & { at: number };
  review?: {
    version: string;
    at: number;
    day: string;
    today: number;
    total: number;
    automatic: boolean;
    surfaceCoal?: boolean;
  };
  retryAt?: number;
  rejectedSites: string[];
  skippedSupply?: Pos[];
  lastNotice?: string;
};

export function shelterMessage(g: Goal) {
  const job = g.shelter!;
  const states = {
    archived: "旧单已留档",
    approval: "旧单待迁移",
    queued: "已受理",
    running: "施工处理中",
    paused: "已暂停",
    succeeded: "已完成",
    cancelled: "已取消",
    failed: "失败",
  };
  const at = g.anchor;
  const position = at ? " · (" + [at.x, at.y, at.z].join(", ") + ")" : "";
  const steps = job.built.length ? " · 已放置 " + job.built.length + " 处" : "";
  const reason = g.reason
    ? " · " + g.reason.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").slice(0, 158)
    : "";
  const next =
    g.state === "paused" && (job.waiting === "input" || job.waiting === "site")
      ? " · 可用 /lofii 补充 " + job.number + " 说明要求"
      : "";
  return (
    "#" +
    job.number +
    " 庇护所 " +
    states[g.state] +
    position +
    steps +
    reason +
    next
  );
}
